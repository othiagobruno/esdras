package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"regexp"
	"strings"
	"syscall/js"
	"time"

	"github.com/syumai/workers-go/cloudflare"
	"github.com/syumai/workers-go/cloudflare/cron"
	"github.com/syumai/workers-go/cloudflare/fetch"
)

var videoIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{11}$`)

const maxImportItems = 50

var errYTDLMissing = &apiError{Status: http.StatusServiceUnavailable, Code: "youtube_unavailable",
	Message: "A importação do YouTube não está configurada no servidor."}

// ytdlCall sends a JSON request to the esdras-ytdl service through its service binding.
func ytdlCall(ctx context.Context, path string, body any) (*http.Response, error) {
	cfg := loadConfig()
	binding := cloudflare.GetBinding("YTDL")
	if binding.IsUndefined() || binding.IsNull() || binding.Type() != js.TypeObject || cfg.InternalToken == "" {
		return nil, errYTDLMissing
	}
	b, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := fetch.NewRequest(ctx, http.MethodPost, "https://esdras-ytdl"+path, bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Internal-Token", cfg.InternalToken)
	return fetch.NewClient(fetch.WithBinding(binding)).Do(req, nil)
}

// POST /v1/youtube/resolve {url}
func (a *App) youtubeResolve(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		URL string `json:"url"`
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	in.URL = strings.TrimSpace(in.URL)
	if in.URL == "" {
		return errBadRequest("cole um link do YouTube ou YouTube Music")
	}
	res, err := ytdlCall(r.Context(), "/resolve", map[string]string{"url": in.URL})
	if err != nil {
		return err
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if res.StatusCode != http.StatusOK {
		var e struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(data, &e)
		if e.Error == "" {
			e.Error = "não foi possível ler este link"
		}
		status := res.StatusCode
		if status >= 500 {
			status = http.StatusBadGateway
		}
		return &apiError{Status: status, Code: "youtube_error", Message: e.Error}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, err = w.Write(data)
	return err
}

type importItem struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Artist      string `json:"artist"`
	DurationSec int64  `json:"durationSec"`
}

// POST /v1/youtube/import {items: [...]}
func (a *App) youtubeImport(w http.ResponseWriter, r *http.Request) error {
	cfg := loadConfig()
	u := currentUser(r)
	var in struct {
		Items []importItem `json:"items"`
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	if len(in.Items) == 0 {
		return errBadRequest("selecione pelo menos uma música")
	}
	if len(in.Items) > maxImportItems {
		return errBadRequest(fmt.Sprintf("importe no máximo %d músicas por vez", maxImportItems))
	}
	existing, err := a.store.SongsByUser(r.Context(), u.ID)
	if err != nil {
		return err
	}
	have := map[string]bool{}
	for _, s := range existing {
		if s.Source == "youtube" && s.Status != StatusFailed {
			have[s.SourceID] = true
		}
	}
	created := []*Song{}
	skipped := 0
	for _, it := range in.Items {
		if !videoIDRe.MatchString(it.ID) || have[it.ID] || it.DurationSec > 20*60 {
			skipped++
			continue
		}
		have[it.ID] = true
		title := truncate(strings.TrimSpace(it.Title), 120)
		if title == "" {
			title = "Música do YouTube"
		}
		now := nowMs()
		s := &Song{
			ID: newID(), UserID: u.ID, Title: title, Artist: truncate(strings.TrimSpace(it.Artist), 120),
			Status: StatusDownloading, Source: "youtube", SourceID: it.ID,
			Thumbnail:   "https://i.ytimg.com/vi/" + it.ID + "/hqdefault.jpg",
			DurationSec: it.DurationSec, ContentType: "audio/mp4", Stems: []string{}, CreatedAt: now, UpdatedAt: now,
		}
		if err := a.store.CreateSong(r.Context(), s); err != nil {
			return err
		}
		created = append(created, s)
	}
	if len(created) > 0 {
		if err := a.enqueueYouTube(r.Context(), created); err != nil {
			return err
		}
	}
	base := cfg.baseURL(requestScheme(r), r.Host)
	out := make([]songJSON, 0, len(created))
	for _, s := range created {
		out = append(out, toSongJSON(s, base, cfg))
	}
	writeJSON(w, http.StatusCreated, map[string]any{"songs": out, "skipped": skipped})
	return nil
}

// enqueueYouTube asks the ytdl service to download the songs' audio.
func (a *App) enqueueYouTube(ctx context.Context, songs []*Song) error {
	jobs := make([]map[string]string, 0, len(songs))
	for _, s := range songs {
		jobs = append(jobs, map[string]string{"songId": s.ID, "videoId": s.SourceID})
	}
	res, err := ytdlCall(ctx, "/enqueue", map[string]any{"jobs": jobs})
	if err == nil {
		defer res.Body.Close()
		if res.StatusCode >= 300 {
			body, _ := io.ReadAll(res.Body)
			err = fmt.Errorf("ytdl enqueue: %d %s", res.StatusCode, body)
		}
	}
	if err != nil {
		for _, s := range songs {
			s.Status = StatusFailed
			s.Error = "Não foi possível iniciar o download do YouTube."
			_ = a.store.SaveSong(ctx, s)
		}
		var ae *apiError
		if errors.As(err, &ae) {
			return ae
		}
		log.Printf("enqueue: %v", err)
		return &apiError{Status: http.StatusBadGateway, Code: "youtube_error", Message: "Serviço do YouTube indisponível. Tente novamente."}
	}
	for _, s := range songs {
		s.Status = StatusDownloading
		s.Error = ""
		s.Progress = 0
		_ = a.store.SaveSong(ctx, s)
	}
	return nil
}

// POST /v1/internal/import-result — called by esdras-ytdl after a download.
func (a *App) importResult(w http.ResponseWriter, r *http.Request) error {
	cfg := loadConfig()
	tok := r.Header.Get("X-Internal-Token")
	if cfg.InternalToken == "" || subtle.ConstantTimeCompare([]byte(tok), []byte(cfg.InternalToken)) != 1 {
		return errUnauthorized("token interno inválido")
	}
	var in struct {
		SongID      string `json:"songId"`
		OK          bool   `json:"ok"`
		Error       string `json:"error"`
		Key         string `json:"key"`
		Ext         string `json:"ext"`
		ContentType string `json:"contentType"`
		SizeBytes   int64  `json:"sizeBytes"`
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	s, err := a.store.SongByID(r.Context(), in.SongID)
	if err != nil {
		return err
	}
	if s == nil || s.Status != StatusDownloading {
		writeJSON(w, http.StatusOK, map[string]any{"ignored": true})
		return nil
	}
	if !in.OK || !strings.HasPrefix(in.Key, "originals/"+s.ID+".") {
		s.Status = StatusFailed
		s.Error = truncate(in.Error, 300)
		if s.Error == "" {
			s.Error = "Falha ao baixar do YouTube."
		}
		if err := a.store.SaveSong(r.Context(), s); err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return nil
	}
	s.OriginalKey = in.Key
	s.ContentType = in.ContentType
	s.SizeBytes = in.SizeBytes
	s.OriginalName = truncate(s.Title, 100) + "." + in.Ext
	if err := a.startSeparation(r.Context(), s, cfg.baseURL(requestScheme(r), r.Host)); err != nil {
		log.Printf("import start %s: %v", s.ID, err)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

// cronTask advances pending songs even if nobody is polling, and expires stuck jobs.
func (a *App) cronTask(ctx context.Context) error {
	if _, err := cron.NewEvent(ctx); err != nil {
		return err
	}
	songs, err := a.store.PendingSongs(ctx, 25)
	if err != nil {
		return err
	}
	now := time.Now().UnixMilli()
	for _, s := range songs {
		age := now - s.UpdatedAt
		switch s.Status {
		case StatusDownloading:
			if age > int64(45*time.Minute/time.Millisecond) {
				s.Status = StatusFailed
				s.Error = "O download do YouTube demorou demais. Tente novamente."
				_ = a.store.SaveSong(ctx, s)
			}
		case StatusProcessing, StatusFinalizing:
			if age > int64(3*time.Hour/time.Millisecond) {
				s.Status = StatusFailed
				s.Error = "A separação demorou demais. Tente novamente."
				_ = a.store.SaveSong(ctx, s)
				continue
			}
			if err := a.syncSong(ctx, s, nil); err != nil {
				log.Printf("cron sync %s: %v", s.ID, err)
			}
		}
	}
	return nil
}

// POST /v1/internal/separation-result — progresso e resultado da separação no Container.
func (a *App) separationResult(w http.ResponseWriter, r *http.Request) error {
	cfg := loadConfig()
	tok := r.Header.Get("X-Internal-Token")
	if cfg.InternalToken == "" || subtle.ConstantTimeCompare([]byte(tok), []byte(cfg.InternalToken)) != 1 {
		return errUnauthorized("token interno inválido")
	}
	var in struct {
		SongID   string `json:"songId"`
		OK       bool   `json:"ok"`
		Done     bool   `json:"done"`
		Progress int64  `json:"progress"`
		Error    string `json:"error"`
		Outputs  []struct {
			Name string `json:"name"`
			Key  string `json:"key"`
		} `json:"outputs"`
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	s, err := a.store.SongByID(r.Context(), in.SongID)
	if err != nil {
		return err
	}
	if s == nil || s.PredictionID != "container" || (s.Status != StatusProcessing && s.Status != StatusFinalizing) {
		writeJSON(w, http.StatusOK, map[string]any{"ignored": true})
		return nil
	}
	switch {
	case !in.OK:
		s.Status = StatusFailed
		s.Error = truncate(in.Error, 300)
		if s.Error == "" {
			s.Error = "A separação falhou."
		}
	case !in.Done:
		if in.Progress > s.Progress && in.Progress < 100 {
			s.Progress = in.Progress
		}
	default:
		stems := []string{}
		for _, o := range in.Outputs {
			if o.Key == stemKey(s.ID, o.Name) {
				stems = append(stems, o.Name)
			}
		}
		if len(stems) == 0 {
			s.Status = StatusFailed
			s.Error = "Nenhuma faixa foi gerada."
		} else {
			s.Stems = stems
			s.Status = StatusSucceeded
			s.Progress = 100
			s.Error = ""
		}
	}
	if err := a.store.SaveSong(r.Context(), s); err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}
