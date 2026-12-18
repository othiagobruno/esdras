package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/esdras/esdras-api/internal/core"
)

// Render é uma versão processada no servidor: as faixas em outro tom ou um mix exportado.
// Funciona como cache — o que ninguém usa por RENDER_TTL_DAYS é apagado.
type Render struct {
	ID        string
	SongID    string
	Kind      string // pitch | mix
	Param     string
	Status    string // processing | succeeded | failed
	Error     string
	Outputs   []renderOutput
	UsedAt    int64
	CreatedAt int64
	UpdatedAt int64
}

type renderOutput struct {
	Name string `json:"name"`
	Key  string `json:"key"`
}

// renderPayload é o que o trabalho de renderização precisa saber além da própria Render.
type renderPayload struct {
	Semitones int                `json:"semitones"`
	Tempo     float64            `json:"tempo,omitempty"`
	Volumes   map[string]float64 `json:"volumes,omitempty"`
}

const (
	renderMaxAttempts = 3
	maxRenderBytes    = 300 << 20
)

// ---------- store ----------

const renderCols = `id, song_id, kind, param, status, error, outputs, used_at, created_at, updated_at`

func scanRender(sc scanner) (*Render, error) {
	var r Render
	var outputs string
	if err := sc.Scan(&r.ID, &r.SongID, &r.Kind, &r.Param, &r.Status, &r.Error, &outputs, &r.UsedAt, &r.CreatedAt, &r.UpdatedAt); err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(outputs), &r.Outputs)
	return &r, nil
}

func (s *Store) queryRenders(ctx context.Context, query string, args ...any) ([]*Render, error) {
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Render{}
	for rows.Next() {
		r, err := scanRender(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) RenderByID(ctx context.Context, id string) (*Render, error) {
	r, err := scanRender(s.db.QueryRowContext(ctx, `SELECT `+renderCols+` FROM renders WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return r, err
}

func (s *Store) SaveRender(ctx context.Context, r *Render) error {
	out, _ := json.Marshal(r.Outputs)
	r.UpdatedAt = nowMs()
	r.UsedAt = r.UpdatedAt
	if r.CreatedAt == 0 {
		r.CreatedAt = r.UpdatedAt
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO renders (`+renderCols+`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET status = excluded.status, error = excluded.error, outputs = excluded.outputs,
		used_at = excluded.used_at, updated_at = excluded.updated_at`,
		r.ID, r.SongID, r.Kind, r.Param, r.Status, r.Error, string(out), r.UsedAt, r.CreatedAt, r.UpdatedAt)
	return err
}

func (s *Store) TouchRender(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE renders SET used_at = ? WHERE id = ?`, nowMs(), id)
	return err
}

func (s *Store) RendersBySong(ctx context.Context, songID string) ([]*Render, error) {
	return s.queryRenders(ctx, `SELECT `+renderCols+` FROM renders WHERE song_id = ?`, songID)
}

func (s *Store) DeleteRender(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM renders WHERE id = ?`, id)
	return err
}

func (s *Store) DeleteRenders(ctx context.Context, songID string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM renders WHERE song_id = ?`, songID)
	return err
}

// UnusedRenders devolve renderizações prontas (ou com falha) que ninguém usa desde `before`.
func (s *Store) UnusedRenders(ctx context.Context, before int64, limit int) ([]*Render, error) {
	return s.queryRenders(ctx, `SELECT `+renderCols+` FROM renders WHERE used_at < ? AND status != 'processing'
		ORDER BY used_at ASC LIMIT ?`, before, limit)
}

// OrphanRenders devolve renderizações "em andamento" que não têm trabalho na fila.
func (s *Store) OrphanRenders(ctx context.Context, before int64, limit int) ([]*Render, error) {
	return s.queryRenders(ctx, `SELECT `+renderCols+` FROM renders WHERE status = 'processing' AND updated_at < ?
		AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.kind = ? AND j.ref = renders.id) LIMIT ?`, before, kindRender, limit)
}

// ---------- JSON ----------

type renderJSON struct {
	Kind      string     `json:"kind"`
	Param     string     `json:"param"`
	Status    string     `json:"status"`
	Error     string     `json:"error"`
	Semitones int        `json:"semitones,omitempty"`
	Stems     []stemJSON `json:"stems,omitempty"`
	URL       string     `json:"url,omitempty"`
	UpdatedAt int64      `json:"updatedAt"`
}

func (a *App) toRenderJSON(r *Render, base string) renderJSON {
	out := renderJSON{Kind: r.Kind, Param: r.Param, Status: r.Status, Error: r.Error, UpdatedAt: r.UpdatedAt}
	if r.Kind == "pitch" {
		out.Semitones, _ = strconv.Atoi(r.Param)
	}
	if r.Status == "succeeded" {
		for _, o := range r.Outputs {
			u := core.SignedFileURL(base, a.cfg.SigningSecret, o.Key, fileURLTTL)
			if r.Kind == "mix" {
				out.URL = u
			} else {
				out.Stems = append(out.Stems, stemJSON{Name: o.Name, URL: u})
			}
		}
	}
	return out
}

// ---------- handlers ----------

func (a *App) readySong(r *http.Request) (*Song, error) {
	s, err := a.ownedSong(r)
	if err != nil {
		return nil, err
	}
	if s.Status != StatusSucceeded || len(s.Stems) == 0 {
		return nil, errConflict("a música ainda não foi separada")
	}
	return s, nil
}

func parseSemitones(v int) (int, error) {
	if v < -12 || v > 12 {
		return 0, errBadRequest("o tom deve ficar entre -12 e +12 semitons")
	}
	return v, nil
}

// reusable diz se a renderização guardada ainda serve: pronta com os arquivos no disco, ou em
// andamento com trabalho na fila. Senão ela é refeita.
func (a *App) reusable(ctx context.Context, rd *Render) bool {
	if rd == nil {
		return false
	}
	switch rd.Status {
	case "succeeded":
		for _, o := range rd.Outputs {
			if !a.files.Exists(o.Key) {
				return false
			}
		}
		if nowMs()-rd.UsedAt > int64(time.Hour/time.Millisecond) {
			_ = a.store.TouchRender(ctx, rd.ID)
		}
		return len(rd.Outputs) > 0
	case "processing":
		if nowMs()-rd.UpdatedAt < 15_000 {
			return true
		}
		ok, err := a.store.JobExists(ctx, jobID(kindRender, rd.ID))
		return ok || err != nil
	}
	return false
}

// ensureRender devolve a renderização pedida, criando e enfileirando quando ainda não existe.
func (a *App) ensureRender(ctx context.Context, s *Song, kind, param string, p renderPayload) (*Render, error) {
	id := s.ID + ":" + kind + ":" + param
	rd, err := a.store.RenderByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if a.reusable(ctx, rd) {
		return rd, nil
	}
	if a.cfg.MediaURL == "" {
		return nil, &apiError{Status: http.StatusServiceUnavailable, Code: "render_unavailable",
			Message: "O processamento de áudio não está configurado no servidor."}
	}
	rd = &Render{ID: id, SongID: s.ID, Kind: kind, Param: param, Status: "processing", Outputs: []renderOutput{}}
	if err := a.store.SaveRender(ctx, rd); err != nil {
		return nil, err
	}
	payload, _ := json.Marshal(p)
	if err := a.queue.Enqueue(ctx, kindRender, rd.ID, s.UserID, string(payload), 0); err != nil {
		rd.Status = "failed"
		rd.Error = "Não foi possível iniciar o processamento."
		_ = a.store.SaveRender(ctx, rd)
		return nil, err
	}
	return rd, nil
}

// POST /v1/songs/{id}/pitch {semitones}
func (a *App) requestPitch(w http.ResponseWriter, r *http.Request) error {
	s, err := a.readySong(r)
	if err != nil {
		return err
	}
	var in struct {
		Semitones int `json:"semitones"`
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	n, err := parseSemitones(in.Semitones)
	if err != nil {
		return err
	}
	if n == 0 {
		return errBadRequest("tom original não precisa ser renderizado")
	}
	rd, err := a.ensureRender(r.Context(), s, "pitch", strconv.Itoa(n), renderPayload{Semitones: n})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"render": a.toRenderJSON(rd, a.base(r))})
	return nil
}

// GET /v1/songs/{id}/pitch/{n}
func (a *App) getPitch(w http.ResponseWriter, r *http.Request) error {
	return a.getRender(w, r, "pitch", r.PathValue("n"))
}

// POST /v1/songs/{id}/mix {semitones, tempo, volumes: {stem: 0..1.5}}
func (a *App) requestMix(w http.ResponseWriter, r *http.Request) error {
	s, err := a.readySong(r)
	if err != nil {
		return err
	}
	var in struct {
		Semitones int                `json:"semitones"`
		Tempo     float64            `json:"tempo"`
		Volumes   map[string]float64 `json:"volumes"`
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	n, err := parseSemitones(in.Semitones)
	if err != nil {
		return err
	}
	if in.Tempo == 0 {
		in.Tempo = 1
	}
	if in.Tempo < 0.5 || in.Tempo > 1.5 {
		return errBadRequest("o andamento deve ficar entre 50% e 150%")
	}
	in.Tempo = math.Round(in.Tempo*100) / 100

	// Parâmetro canônico: o mesmo mix pedido de novo reaproveita o mesmo arquivo.
	names := append([]string{}, s.Stems...)
	sort.Strings(names)
	volumes := map[string]float64{}
	canon := []string{fmt.Sprintf("p%d", n), fmt.Sprintf("t%.2f", in.Tempo)}
	for _, name := range names {
		v, ok := in.Volumes[name]
		if !ok {
			v = 1
		}
		v = math.Max(0, math.Min(1.5, math.Round(v*100)/100))
		canon = append(canon, fmt.Sprintf("%s=%.2f", name, v))
		if v > 0 {
			volumes[name] = v
		}
	}
	if len(volumes) == 0 {
		return errBadRequest("ative pelo menos uma faixa para exportar")
	}
	sum := sha256.Sum256([]byte(strings.Join(canon, "|")))
	param := hex.EncodeToString(sum[:])[:16]
	rd, err := a.ensureRender(r.Context(), s, "mix", param, renderPayload{Semitones: n, Tempo: in.Tempo, Volumes: volumes})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"render": a.toRenderJSON(rd, a.base(r))})
	return nil
}

// GET /v1/songs/{id}/mix/{param}
func (a *App) getMix(w http.ResponseWriter, r *http.Request) error {
	return a.getRender(w, r, "mix", r.PathValue("param"))
}

func (a *App) getRender(w http.ResponseWriter, r *http.Request, kind, param string) error {
	s, err := a.ownedSong(r)
	if err != nil {
		return err
	}
	rd, err := a.store.RenderByID(r.Context(), s.ID+":"+kind+":"+param)
	if err != nil {
		return err
	}
	if rd == nil {
		return errNotFound("renderização não encontrada")
	}
	if rd.Status != "failed" && !a.reusable(r.Context(), rd) {
		rd.Status = "failed"
		rd.Error = "O processamento foi interrompido. Tente novamente."
		_ = a.store.SaveRender(r.Context(), rd)
	}
	writeJSON(w, http.StatusOK, map[string]any{"render": a.toRenderJSON(rd, a.base(r))})
	return nil
}

// ---------- trabalho de renderização ----------

func (a *App) runRender(ctx context.Context, j *Job) outcome {
	rd, err := a.store.RenderByID(ctx, j.Ref)
	if err != nil {
		return retryIn(10*time.Second, j.Attempts)
	}
	if rd == nil || rd.Status != "processing" {
		return done
	}
	fail := func(msg string) outcome {
		rd.Status = "failed"
		rd.Error = msg
		if err := a.store.SaveRender(ctx, rd); err != nil {
			log.Printf("gravar falha da renderização %s: %v", rd.ID, err)
		}
		return done
	}
	s, err := a.store.SongByID(ctx, rd.SongID)
	if err != nil {
		return retryIn(10*time.Second, j.Attempts)
	}
	if s == nil || s.Status != StatusSucceeded || len(s.Stems) == 0 {
		return fail("A música não está mais disponível.")
	}
	var p renderPayload
	_ = json.Unmarshal([]byte(j.Payload), &p)

	started := time.Now()
	var outputs []renderOutput
	switch rd.Kind {
	case "pitch":
		outputs, err = a.renderPitch(ctx, s, p.Semitones)
	case "mix":
		outputs, err = a.renderMix(ctx, s, rd.Param, p)
	default:
		return fail("Tipo de processamento desconhecido.")
	}
	if ctx.Err() != nil {
		return done // o servidor está parando: o trabalho volta à fila na próxima partida
	}
	if err != nil {
		log.Printf("renderização %s falhou (tentativa %d): %v", rd.ID, j.Attempts+1, err)
		var me *mediaError
		rejected := errors.As(err, &me) && me.Status >= 400 && me.Status < 500
		if !rejected && j.Attempts+1 < renderMaxAttempts {
			return retryIn(15*time.Second*time.Duration(j.Attempts+1), j.Attempts+1)
		}
		return fail("Falha ao processar o áudio. Tente novamente.")
	}
	// a música (ou a renderização) pode ter sido apagada enquanto processava
	if cur, err := a.store.RenderByID(ctx, rd.ID); err == nil && cur == nil {
		for _, o := range outputs {
			a.files.Delete(o.Key)
		}
		return done
	}
	rd.Outputs = outputs
	rd.Status = "succeeded"
	rd.Error = ""
	if err := a.store.SaveRender(ctx, rd); err != nil {
		return retryIn(10*time.Second, j.Attempts)
	}
	log.Printf("renderização %s pronta em %s", rd.ID, time.Since(started).Round(100*time.Millisecond))
	return done
}

// stemURL é o link pelo qual o serviço de mídia baixa uma faixa da API (rede privada).
func (a *App) stemURL(s *Song, name string) string {
	return core.SignedFileURL(a.cfg.internalBase(), a.cfg.SigningSecret, stemKey(s.ID, name), 2*time.Hour)
}

// process manda um pedido de ffmpeg ao serviço de mídia e grava o MP3 devolvido na chave.
func (a *App) process(ctx context.Context, key string, body map[string]any) error {
	cctx, cancel := context.WithTimeout(ctx, 20*time.Minute)
	defer cancel()
	res, err := a.mediaCall(cctx, "/process", body)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	size, _, err := a.files.Put(key, res.Body, maxRenderBytes)
	if err == nil && size < 1024 {
		a.files.Delete(key)
		err = errors.New("áudio processado vazio")
	}
	return err
}

// renderPitch muda o tom de cada faixa (a voz preserva os formantes). Poucas faixas por vez
// (RENDER_STEMS): o rubberband usa um núcleo inteiro por faixa.
func (a *App) renderPitch(ctx context.Context, s *Song, semitones int) ([]renderOutput, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	outputs := make([]renderOutput, len(s.Stems))
	slots := make(chan struct{}, max(1, a.cfg.RenderStems))
	var (
		wg    sync.WaitGroup
		mu    sync.Mutex
		first error
	)
	for i, name := range s.Stems {
		key := fmt.Sprintf("stems/%s/p%d/%s.mp3", s.ID, semitones, name)
		outputs[i] = renderOutput{Name: name, Key: key}
		wg.Add(1)
		go func() {
			defer wg.Done()
			select {
			case slots <- struct{}{}:
				defer func() { <-slots }()
			case <-ctx.Done():
				return
			}
			err := a.process(ctx, key, map[string]any{
				"op": "pitch", "url": a.stemURL(s, name), "semitones": semitones, "formant": name == "vocals",
			})
			if err != nil {
				mu.Lock()
				if first == nil {
					first = fmt.Errorf("%s: %w", name, err)
				}
				mu.Unlock()
				cancel()
			}
		}()
	}
	wg.Wait()
	if first != nil {
		a.files.DeleteTree(fmt.Sprintf("stems/%s/p%d", s.ID, semitones))
		return nil, first
	}
	return outputs, nil
}

// renderMix junta as faixas com os volumes pedidos (e tom/andamento) num único MP3.
func (a *App) renderMix(ctx context.Context, s *Song, param string, p renderPayload) ([]renderOutput, error) {
	inputs := []map[string]any{}
	for _, name := range s.Stems {
		if v := p.Volumes[name]; v > 0 {
			inputs = append(inputs, map[string]any{"url": a.stemURL(s, name), "volume": v})
		}
	}
	if len(inputs) == 0 {
		return nil, &mediaError{Status: http.StatusBadRequest, Message: "nenhuma faixa ativa"}
	}
	tempo := p.Tempo
	if tempo == 0 {
		tempo = 1
	}
	key := fmt.Sprintf("mixes/%s/%s.mp3", s.ID, param)
	err := a.process(ctx, key, map[string]any{"op": "mix", "inputs": inputs, "semitones": p.Semitones, "tempo": tempo})
	if err != nil {
		return nil, err
	}
	return []renderOutput{{Name: "mix", Key: key}}, nil
}

// removeRenderFiles apaga os arquivos de uma renderização.
func (a *App) removeRenderFiles(rd *Render) {
	for _, o := range rd.Outputs {
		a.files.Delete(o.Key)
	}
	if rd.Kind == "pitch" {
		a.files.DeleteTree("stems/" + rd.SongID + "/p" + rd.Param)
	}
}

// removeRenders apaga as renderizações de uma música (arquivos e registros).
func (a *App) removeRenders(ctx context.Context, songID string) {
	renders, err := a.store.RendersBySong(ctx, songID)
	if err != nil {
		return
	}
	for _, rd := range renders {
		a.removeRenderFiles(rd)
	}
	_ = a.store.DeleteRenders(ctx, songID)
}
