package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/esdras/esdras-api/internal/core"
)

// Render is a server-side processed version of a song: pitch-shifted stems or an exported mix.
type Render struct {
	ID        string
	SongID    string
	Kind      string // pitch | mix
	Param     string
	Status    string // processing | succeeded | failed
	Error     string
	Outputs   []renderOutput
	CreatedAt int64
	UpdatedAt int64
}

type renderOutput struct {
	Name string `json:"name"`
	Key  string `json:"key"`
}

const renderStale = 15 * 60 * 1000 // ms: a job "processing" older than this can be restarted

// ---------- store ----------

func (s *Store) RenderByID(ctx context.Context, id string) (*Render, error) {
	var r Render
	var outputs string
	err := s.db.QueryRowContext(ctx, `SELECT id, song_id, kind, param, status, error, outputs, created_at, updated_at
		FROM renders WHERE id = ?`, id).Scan(&r.ID, &r.SongID, &r.Kind, &r.Param, &r.Status, &r.Error, &outputs, &r.CreatedAt, &r.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(outputs), &r.Outputs)
	return &r, nil
}

func (s *Store) SaveRender(ctx context.Context, r *Render) error {
	out, _ := json.Marshal(r.Outputs)
	r.UpdatedAt = nowMs()
	if r.CreatedAt == 0 {
		r.CreatedAt = r.UpdatedAt
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO renders (id, song_id, kind, param, status, error, outputs, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET status = excluded.status, error = excluded.error, outputs = excluded.outputs,
		updated_at = excluded.updated_at`,
		r.ID, r.SongID, r.Kind, r.Param, r.Status, r.Error, string(out), r.CreatedAt, r.UpdatedAt)
	return err
}

func (s *Store) RendersBySong(ctx context.Context, songID string) ([]*Render, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, song_id, kind, param, status, error, outputs, created_at, updated_at
		FROM renders WHERE song_id = ?`, songID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Render{}
	for rows.Next() {
		var r Render
		var outputs string
		if err := rows.Scan(&r.ID, &r.SongID, &r.Kind, &r.Param, &r.Status, &r.Error, &outputs, &r.CreatedAt, &r.UpdatedAt); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(outputs), &r.Outputs)
		out = append(out, &r)
	}
	return out, rows.Err()
}

func (s *Store) DeleteRenders(ctx context.Context, songID string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM renders WHERE song_id = ?`, songID)
	return err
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

func toRenderJSON(r *Render, base string, cfg Config) renderJSON {
	out := renderJSON{Kind: r.Kind, Param: r.Param, Status: r.Status, Error: r.Error, UpdatedAt: r.UpdatedAt}
	if r.Kind == "pitch" {
		out.Semitones, _ = strconv.Atoi(r.Param)
	}
	if r.Status == "succeeded" {
		for _, o := range r.Outputs {
			u := core.SignedFileURL(base, cfg.SigningSecret, o.Key, fileURLTTL)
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

// POST /v1/songs/{id}/pitch {semitones}
func (a *App) requestPitch(w http.ResponseWriter, r *http.Request) error {
	cfg := loadConfig()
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
	base := cfg.baseURL(requestScheme(r), r.Host)
	param := strconv.Itoa(n)
	rd, err := a.store.RenderByID(r.Context(), s.ID+":pitch:"+param)
	if err != nil {
		return err
	}
	if rd == nil || rd.Status == "failed" || (rd.Status == "processing" && nowMs()-rd.UpdatedAt > renderStale) {
		inputs := []map[string]any{}
		for _, name := range s.Stems {
			inputs = append(inputs, map[string]any{
				"name":      name,
				"url":       core.SignedFileURL(base, cfg.SigningSecret, stemKey(s.ID, name), 2*time.Hour),
				"outputKey": fmt.Sprintf("stems/%s/p%d/%s.mp3", s.ID, n, name),
				"formant":   name == "vocals",
			})
		}
		rd = &Render{ID: s.ID + ":pitch:" + param, SongID: s.ID, Kind: "pitch", Param: param, Status: "processing", Outputs: []renderOutput{}}
		if err := a.startRender(r.Context(), rd, map[string]any{"op": "pitch", "semitones": n, "inputs": inputs}); err != nil {
			return err
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"render": toRenderJSON(rd, base, cfg)})
	return nil
}

// GET /v1/songs/{id}/pitch/{n}
func (a *App) getPitch(w http.ResponseWriter, r *http.Request) error {
	return a.getRender(w, r, "pitch", r.PathValue("n"))
}

// POST /v1/songs/{id}/mix {semitones, tempo, volumes: {stem: 0..1.5}}
func (a *App) requestMix(w http.ResponseWriter, r *http.Request) error {
	cfg := loadConfig()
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
	base := cfg.baseURL(requestScheme(r), r.Host)

	// Monta a lista de faixas e um parâmetro canônico (mesmo mix => mesmo arquivo).
	names := append([]string{}, s.Stems...)
	sort.Strings(names)
	inputs := []map[string]any{}
	canon := []string{fmt.Sprintf("p%d", n), fmt.Sprintf("t%.2f", in.Tempo)}
	for _, name := range names {
		v, ok := in.Volumes[name]
		if !ok {
			v = 1
		}
		v = math.Max(0, math.Min(1.5, math.Round(v*100)/100))
		canon = append(canon, fmt.Sprintf("%s=%.2f", name, v))
		if v == 0 {
			continue
		}
		inputs = append(inputs, map[string]any{
			"name":   name,
			"url":    core.SignedFileURL(base, cfg.SigningSecret, stemKey(s.ID, name), 2*time.Hour),
			"volume": v,
		})
	}
	if len(inputs) == 0 {
		return errBadRequest("ative pelo menos uma faixa para exportar")
	}
	sum := sha256.Sum256([]byte(strings.Join(canon, "|")))
	param := hex.EncodeToString(sum[:])[:16]
	rd, err := a.store.RenderByID(r.Context(), s.ID+":mix:"+param)
	if err != nil {
		return err
	}
	if rd == nil || rd.Status == "failed" || (rd.Status == "processing" && nowMs()-rd.UpdatedAt > renderStale) {
		rd = &Render{ID: s.ID + ":mix:" + param, SongID: s.ID, Kind: "mix", Param: param, Status: "processing", Outputs: []renderOutput{}}
		job := map[string]any{
			"op": "mix", "semitones": n, "tempo": in.Tempo, "inputs": inputs,
			"outputKey": fmt.Sprintf("mixes/%s/%s.mp3", s.ID, param),
		}
		if err := a.startRender(r.Context(), rd, job); err != nil {
			return err
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"render": toRenderJSON(rd, base, cfg)})
	return nil
}

// GET /v1/songs/{id}/mix/{param}
func (a *App) getMix(w http.ResponseWriter, r *http.Request) error {
	return a.getRender(w, r, "mix", r.PathValue("param"))
}

func (a *App) getRender(w http.ResponseWriter, r *http.Request, kind, param string) error {
	cfg := loadConfig()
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
	if rd.Status == "processing" && nowMs()-rd.UpdatedAt > renderStale {
		rd.Status = "failed"
		rd.Error = "O processamento demorou demais. Tente novamente."
		_ = a.store.SaveRender(r.Context(), rd)
	}
	writeJSON(w, http.StatusOK, map[string]any{"render": toRenderJSON(rd, cfg.baseURL(requestScheme(r), r.Host), cfg)})
	return nil
}

func (a *App) startRender(ctx context.Context, rd *Render, job map[string]any) error {
	rd.Status = "processing"
	rd.Error = ""
	if err := a.store.SaveRender(ctx, rd); err != nil {
		return err
	}
	job["type"] = "render"
	job["renderId"] = rd.ID
	job["songId"] = rd.SongID
	res, err := ytdlCall(ctx, "/enqueue", map[string]any{"jobs": []any{job}})
	if err == nil {
		defer res.Body.Close()
		if res.StatusCode >= 300 {
			b, _ := io.ReadAll(res.Body)
			err = fmt.Errorf("enqueue render: %d %s", res.StatusCode, b)
		}
	}
	if err != nil {
		rd.Status = "failed"
		rd.Error = "Serviço de processamento indisponível."
		_ = a.store.SaveRender(ctx, rd)
		var ae *apiError
		if errors.As(err, &ae) {
			return ae
		}
		log.Printf("start render %s: %v", rd.ID, err)
		return &apiError{Status: http.StatusBadGateway, Code: "render_error", Message: "Serviço de processamento indisponível. Tente novamente."}
	}
	return nil
}

// POST /v1/internal/render-result — called by esdras-ytdl when a render finishes.
func (a *App) renderResult(w http.ResponseWriter, r *http.Request) error {
	cfg := loadConfig()
	tok := r.Header.Get("X-Internal-Token")
	if cfg.InternalToken == "" || subtle.ConstantTimeCompare([]byte(tok), []byte(cfg.InternalToken)) != 1 {
		return errUnauthorized("token interno inválido")
	}
	var in struct {
		RenderID string         `json:"renderId"`
		OK       bool           `json:"ok"`
		Error    string         `json:"error"`
		Outputs  []renderOutput `json:"outputs"`
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	rd, err := a.store.RenderByID(r.Context(), in.RenderID)
	if err != nil {
		return err
	}
	if rd == nil {
		writeJSON(w, http.StatusOK, map[string]any{"ignored": true})
		return nil
	}
	if in.OK && len(in.Outputs) > 0 {
		valid := []renderOutput{}
		for _, o := range in.Outputs {
			if strings.HasPrefix(o.Key, "stems/"+rd.SongID+"/") || strings.HasPrefix(o.Key, "mixes/"+rd.SongID+"/") {
				valid = append(valid, o)
			}
		}
		rd.Outputs = valid
		rd.Status = "succeeded"
		rd.Error = ""
	} else {
		rd.Status = "failed"
		rd.Error = truncate(in.Error, 300)
		if rd.Error == "" {
			rd.Error = "Falha ao processar o áudio."
		}
	}
	if err := a.store.SaveRender(r.Context(), rd); err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

// removeRenders deletes rendered files and rows of a song.
func (a *App) removeRenders(ctx context.Context, songID string) {
	renders, err := a.store.RendersBySong(ctx, songID)
	if err != nil {
		return
	}
	b, err := bucket()
	if err == nil {
		for _, rd := range renders {
			for _, o := range rd.Outputs {
				_ = b.Delete(o.Key)
			}
		}
	}
	_ = a.store.DeleteRenders(ctx, songID)
}
