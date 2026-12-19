package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"regexp"
	"time"

	"github.com/esdras/esdras-api/internal/core"
)

// O separador (Demucs) é um serviço à parte na rede privada. A API manda uma música por vez,
// acompanha o progresso e busca as faixas prontas:
//
//	POST   /jobs {id, url, maxDurationSec}  começa (ou reencontra) a separação
//	GET    /jobs/<id>                       estado: queued | running | done | error
//	GET    /jobs/<id>/<stem>                MP3 da faixa
//	DELETE /jobs/<id>                       cancela e apaga os arquivos
var sepPoll = 2 * time.Second // intervalo entre as consultas de progresso

const (
	sepStall       = 8 * time.Minute // rodando sem nenhum avanço: desiste desta tentativa
	sepUnreachable = 4 * time.Minute // separador fora do ar (deploy, reinício): devolve à fila
	sepMaxAttempts = 3
	maxStemBytes   = 200 << 20
)

type sepStatus struct {
	State       string   `json:"state"`
	Progress    int64    `json:"progress"`
	Position    int      `json:"position"`
	Error       string   `json:"error"`
	Retryable   bool     `json:"retryable"`
	Stems       []string `json:"stems"`
	BPM         float64  `json:"bpm"`
	Key         string   `json:"key"`
	DurationSec float64  `json:"durationSec"`
}

var errSepMissing = errors.New("separação desconhecida pelo separador")

func (a *App) sepDo(ctx context.Context, method, path string, body any) (*http.Response, error) {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, a.cfg.SeparatorURL+path, rd)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if a.cfg.InternalToken != "" {
		req.Header.Set("X-Internal-Token", a.cfg.InternalToken)
	}
	return a.http.Do(req)
}

// sepState faz uma chamada que devolve o estado da separação.
func (a *App) sepState(ctx context.Context, method, path string, body any) (*sepStatus, error) {
	cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	res, err := a.sepDo(cctx, method, path, body)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	if res.StatusCode == http.StatusNotFound {
		return nil, errSepMissing
	}
	if res.StatusCode >= 300 {
		return nil, fmt.Errorf("separador respondeu %d: %s", res.StatusCode, truncate(string(data), 200))
	}
	var st sepStatus
	if err := json.Unmarshal(data, &st); err != nil {
		return nil, fmt.Errorf("resposta inválida do separador: %w", err)
	}
	return &st, nil
}

// cancelSeparation avisa o separador para largar a música (apagada pelo usuário, por exemplo).
func (a *App) cancelSeparation(songID string) {
	if a.cfg.Separator == "mock" || a.cfg.SeparatorURL == "" {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if res, err := a.sepDo(ctx, http.MethodDelete, "/jobs/"+songID, nil); err == nil {
			res.Body.Close()
		}
	}()
}

func (a *App) runSeparate(ctx context.Context, j *Job) outcome {
	s, err := a.store.SongByID(ctx, j.Ref)
	if err != nil {
		return retryIn(15*time.Second, j.Attempts)
	}
	if s == nil || s.Status != StatusProcessing {
		return done
	}
	if s.OriginalKey == "" || !a.files.Exists(s.OriginalKey) {
		a.failSong(ctx, s, "O arquivo original não está mais no servidor. Envie a música de novo.", "")
		return done
	}
	if ok, err := a.tryClone(ctx, s); err != nil {
		log.Printf("reaproveitar %s: %v", s.ID, err)
	} else if ok {
		return done
	}
	// o Mac desta pessoa está separando: deixa a música para ele, que é muito mais rápido
	if j.Payload != serverOnly && a.macs.active(s.UserID) {
		return retryIn(macDeferCheck, j.Attempts)
	}
	a.files.DeleteTree("stems/" + s.ID) // sobras de um envio interrompido
	// o mesmo áudio já está sendo separado para outra música: espera e reaproveita
	if busy, _ := a.store.SameAudioAhead(ctx, s, kindSeparate); busy {
		return retryIn(leaderWait, j.Attempts)
	}
	// a outra cópia pode ter ficado pronta entre as duas consultas acima: confere de novo
	if ok, _ := a.tryClone(ctx, s); ok {
		return done
	}
	if a.cfg.Separator == "mock" {
		return a.mockSeparate(ctx, s)
	}
	if a.cfg.SeparatorURL == "" {
		a.failSong(ctx, s, "A separação de faixas não está configurada no servidor.", "")
		return done
	}

	started := time.Now()
	submit := func() (*sepStatus, error) {
		return a.sepState(ctx, http.MethodPost, "/jobs", map[string]any{
			"id":             s.ID,
			"url":            core.SignedFileURL(a.cfg.internalBase(), a.cfg.SigningSecret, s.OriginalKey, 6*time.Hour),
			"maxDurationSec": a.cfg.MaxDurationSec + 120,
		})
	}
	st, err := submit()
	var (
		downSince  time.Time
		lastChange = time.Now()
		lastSeen   = [3]int64{-1, -1, -1}
		lastSaved  = int64(-1)
		resubmits  = 0
	)
	tick := time.NewTicker(sepPoll)
	defer tick.Stop()
	for {
		// a música pode ter sido apagada, ou o Mac da pessoa pode ter assumido
		if ours, lookupErr := a.store.SeparationIsOurs(ctx, s.ID); lookupErr == nil && !ours {
			a.cancelSeparation(s.ID)
			return done
		}
		switch {
		case ctx.Err() != nil:
			return done // o servidor está parando: a música volta à fila na próxima partida
		case errors.Is(err, errSepMissing):
			// o separador reiniciou e esqueceu a música: manda de novo
			if resubmits++; resubmits > 3 {
				return a.separationInterrupted(ctx, s, j, "O separador reiniciou várias vezes. Toque em tentar de novo.")
			}
			st, err = submit()
			continue
		case err != nil:
			if downSince.IsZero() {
				downSince = time.Now()
				log.Printf("separador inacessível (%s): %v", s.ID, err)
			}
			if time.Since(downSince) > sepUnreachable {
				return a.separationInterrupted(ctx, s, j, "O separador não respondeu. Toque em tentar de novo.")
			}
		default:
			downSince = time.Time{}
			switch st.State {
			case "done":
				return a.collectStems(ctx, s, j, st, started)
			case "error":
				a.cancelSeparation(s.ID)
				log.Printf("separação de %s falhou: %s", s.ID, st.Error)
				if st.Retryable {
					return a.separationInterrupted(ctx, s, j, st.Error)
				}
				a.failSong(ctx, s, st.Error, "A separação falhou.")
				return done
			}
			seen := [3]int64{st.Progress, int64(st.Position), int64(len(st.State))}
			if seen != lastSeen {
				lastSeen, lastChange = seen, time.Now()
			}
			if p := min(st.Progress, 99); p > lastSaved {
				lastSaved = p
				_ = a.store.SetSongProgress(ctx, s.ID, StatusProcessing, p)
			}
			if st.State == "running" && time.Since(lastChange) > sepStall {
				a.cancelSeparation(s.ID)
				return a.separationInterrupted(ctx, s, j, "A separação parou de responder. Toque em tentar de novo.")
			}
		}
		select {
		case <-ctx.Done():
			return done
		case <-tick.C:
		}
		st, err = a.sepState(ctx, http.MethodGet, "/jobs/"+s.ID, nil)
	}
}

// separationInterrupted recoloca a música na fila (até sepMaxAttempts) ou desiste com a mensagem.
func (a *App) separationInterrupted(ctx context.Context, s *Song, j *Job, msg string) outcome {
	if ctx.Err() != nil {
		return done
	}
	if ours, err := a.store.SeparationIsOurs(ctx, s.ID); err == nil && !ours {
		return done
	}
	attempt := j.Attempts + 1
	if attempt >= sepMaxAttempts {
		a.failSong(ctx, s, msg, "A separação falhou.")
		return done
	}
	log.Printf("separação de %s interrompida (tentativa %d): %s", s.ID, attempt, msg)
	_ = a.store.SetSongProgress(ctx, s.ID, StatusProcessing, 0)
	return retryIn(20*time.Second*time.Duration(attempt), attempt)
}

var musicalKeyRe = regexp.MustCompile(`^[A-G][#b]?m?$`)

// collectStems traz as faixas prontas do separador para o disco e conclui a música.
func (a *App) collectStems(ctx context.Context, s *Song, j *Job, st *sepStatus, started time.Time) outcome {
	ready := map[string]bool{}
	for _, name := range st.Stems {
		ready[name] = true
	}
	stems := []string{}
	for _, name := range stemOrder {
		if !ready[name] {
			continue
		}
		if err := a.fetchStem(ctx, s.ID, name); err != nil {
			if ours, lookupErr := a.store.SeparationIsOurs(ctx, s.ID); lookupErr == nil && !ours {
				return done // o Mac assumiu: as faixas agora são dele
			}
			log.Printf("buscar faixa %s de %s: %v", name, s.ID, err)
			a.files.DeleteTree("stems/" + s.ID)
			return a.separationInterrupted(ctx, s, j, "Não foi possível guardar as faixas. Toque em tentar de novo.")
		}
		stems = append(stems, name)
	}
	a.cancelSeparation(s.ID) // já temos tudo: libera o disco do separador
	if len(stems) == 0 {
		a.failSong(ctx, s, "Nenhuma faixa foi gerada.", "")
		return done
	}
	cur, err := a.store.SongByID(ctx, s.ID)
	if err != nil {
		return retryIn(15*time.Second, j.Attempts)
	}
	if cur == nil { // apagada enquanto separava
		a.files.DeleteTree("stems/" + s.ID)
		return done
	}
	if cur.Status != StatusProcessing {
		return done
	}
	if err := a.completeSong(ctx, cur, stems, st.BPM, st.Key, st.DurationSec); err != nil {
		return retryIn(15*time.Second, j.Attempts)
	}
	log.Printf("música %s separada em %s (%d faixas, %d s de áudio)", cur.ID, time.Since(started).Round(time.Second), len(stems), cur.DurationSec)
	return done
}

// completeSong grava a música como pronta, com as faixas e as estimativas de andamento e tom.
func (a *App) completeSong(ctx context.Context, s *Song, stems []string, bpm float64, key string, durationSec float64) error {
	s.Stems = stems
	s.Status = StatusSucceeded
	s.Progress = 100
	s.Error = ""
	s.Detail = ""
	s.Restarts = 0
	if s.DurationSec == 0 && durationSec > 0 && durationSec < 24*3600 {
		s.DurationSec = int64(math.Round(durationSec))
	}
	if err := a.store.SaveSong(ctx, s); err != nil {
		return err
	}
	if bpm < 30 || bpm > 300 {
		bpm = 0
	}
	if !musicalKeyRe.MatchString(key) {
		key = ""
	}
	if bpm > 0 || key != "" {
		_ = a.store.FillSongAnalysis(ctx, s.ID, math.Round(bpm), key)
	}
	return nil
}

func (a *App) fetchStem(ctx context.Context, songID, name string) error {
	cctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	res, err := a.sepDo(cctx, http.MethodGet, "/jobs/"+songID+"/"+name, nil)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("separador respondeu %d", res.StatusCode)
	}
	size, _, err := a.files.Put(stemKey(songID, name), res.Body, maxStemBytes)
	if err == nil && size < 1024 {
		err = errors.New("faixa vazia")
	}
	return err
}

// mockSeparate (SEPARATOR=mock, só desenvolvimento) "separa" copiando o original para cada faixa.
func (a *App) mockSeparate(ctx context.Context, s *Song) outcome {
	for i, name := range stemOrder {
		select {
		case <-ctx.Done():
			return done
		case <-time.After(150 * time.Millisecond):
		}
		if err := a.files.Link(s.OriginalKey, stemKey(s.ID, name)); err != nil {
			a.failSong(ctx, s, "Falha na separação de teste.", "")
			return done
		}
		_ = a.store.SetSongProgress(ctx, s.ID, StatusProcessing, int64((i+1)*100/len(stemOrder)-1))
	}
	cur, err := a.store.SongByID(ctx, s.ID)
	if err != nil || cur == nil || cur.Status != StatusProcessing {
		return done
	}
	cur.Stems = append([]string{}, stemOrder...)
	cur.Status = StatusSucceeded
	cur.Progress = 100
	cur.Restarts = 0
	_ = a.store.SaveSong(ctx, cur)
	return done
}
