package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"github.com/esdras/esdras-api/internal/core"
	"io"
	"log"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/syumai/workers-go/cloudflare"
	"github.com/syumai/workers-go/cloudflare/fetch"
	"github.com/syumai/workers-go/cloudflare/r2"
)

// stemOrder is the display order of stems produced by htdemucs_6s.
var stemOrder = []string{"vocals", "guitar", "drums", "bass", "piano", "other"}

const fileURLTTL = 12 * time.Hour

// maxRetryBatch limita quantas músicas com falha voltam para a fila num só pedido.
const maxRetryBatch = 150

func bucket() (*r2.Bucket, error) { return r2.NewBucket("BUCKET") }

func stemKey(songID, stem string) string { return "stems/" + songID + "/" + stem + ".mp3" }

// ---------- JSON ----------

type stemJSON struct {
	Name string `json:"name"`
	URL  string `json:"url"`
}

type songJSON struct {
	ID           string     `json:"id"`
	Title        string     `json:"title"`
	Artist       string     `json:"artist"`
	Status       string     `json:"status"`
	Progress     int64      `json:"progress"`
	Error        string     `json:"error"`
	Detail       string     `json:"detail"`
	OriginalName string     `json:"originalName"`
	SizeBytes    int64      `json:"sizeBytes"`
	BPM          float64    `json:"bpm"`
	Key          string     `json:"key"`
	OriginalURL  string     `json:"originalUrl"`
	Source       string     `json:"source"`
	SourceID     string     `json:"sourceId"`
	Thumbnail    string     `json:"thumbnail"`
	DurationSec  int64      `json:"durationSec"`
	Stems        []stemJSON `json:"stems"`
	CreatedAt    int64      `json:"createdAt"`
	UpdatedAt    int64      `json:"updatedAt"`
}

func toSongJSON(s *Song, base string, cfg Config) songJSON {
	status := s.Status
	if status == StatusFinalizing {
		status = StatusProcessing
	}
	out := songJSON{
		ID: s.ID, Title: s.Title, Artist: s.Artist, Status: status, Progress: s.Progress, Error: s.Error, Detail: s.Detail,
		OriginalName: s.OriginalName, SizeBytes: s.SizeBytes, BPM: s.BPM, Key: s.MusicalKey,
		Source: s.Source, SourceID: s.SourceID, Thumbnail: s.Thumbnail, DurationSec: s.DurationSec,
		Stems: []stemJSON{}, CreatedAt: s.CreatedAt, UpdatedAt: s.UpdatedAt,
	}
	if s.OriginalKey != "" {
		out.OriginalURL = core.SignedFileURL(base, cfg.SigningSecret, s.OriginalKey, fileURLTTL)
	}
	if s.Status == StatusSucceeded {
		for _, name := range s.Stems {
			out.Stems = append(out.Stems, stemJSON{Name: name, URL: core.SignedFileURL(base, cfg.SigningSecret, stemKey(s.ID, name), fileURLTTL)})
		}
	}
	return out
}

func (a *App) ownedSong(r *http.Request) (*Song, error) {
	s, err := a.store.SongByID(r.Context(), r.PathValue("id"))
	if err != nil {
		return nil, err
	}
	if s == nil || s.UserID != currentUser(r).ID {
		return nil, errNotFound("música não encontrada")
	}
	return s, nil
}

// ---------- handlers ----------

func (a *App) listSongs(w http.ResponseWriter, r *http.Request) error {
	cfg := loadConfig()
	base := cfg.baseURL(requestScheme(r), r.Host)
	songs, err := a.store.SongsByUser(r.Context(), currentUser(r).ID)
	if err != nil {
		return err
	}
	out := make([]songJSON, 0, len(songs))
	for _, s := range songs {
		out = append(out, toSongJSON(s, base, cfg))
	}
	writeJSON(w, http.StatusOK, map[string]any{"songs": out})
	return nil
}

func (a *App) getSong(w http.ResponseWriter, r *http.Request) error {
	cfg := loadConfig()
	base := cfg.baseURL(requestScheme(r), r.Host)
	s, err := a.ownedSong(r)
	if err != nil {
		return err
	}
	if s.Status == StatusProcessing || s.Status == StatusFinalizing {
		if err := a.syncSong(r.Context(), s, nil); err != nil {
			log.Printf("sync %s: %v", s.ID, err)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"song": toSongJSON(s, base, cfg)})
	return nil
}

var allowedExt = map[string]string{
	".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".aac": "audio/aac",
	".flac": "audio/flac", ".ogg": "audio/ogg", ".opus": "audio/ogg", ".mp4": "video/mp4", ".webm": "audio/webm",
}

func headerText(r *http.Request, name string) string {
	v := r.Header.Get(name)
	if dec, err := url.QueryUnescape(v); err == nil {
		v = dec
	}
	return strings.TrimSpace(v)
}

func truncate(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n])
}

// uploadSong receives the raw audio file in the request body.
// Headers: Content-Type, X-Filename, X-Title, X-Artist (URL-encoded).
func (a *App) uploadSong(w http.ResponseWriter, r *http.Request) error {
	cfg := loadConfig()
	u := currentUser(r)
	filename := truncate(headerText(r, "X-Filename"), 200)
	if filename == "" {
		filename = "musica.mp3"
	}
	ext := strings.ToLower(path.Ext(filename))
	ctype, ok := allowedExt[ext]
	if !ok {
		return errBadRequest("formato não suportado. Use MP3, WAV, M4A, AAC, FLAC, OGG ou MP4")
	}
	maxBytes := int64(cfg.MaxUploadMB) << 20
	if r.ContentLength > maxBytes {
		return errBadRequest(fmt.Sprintf("arquivo muito grande (máximo %d MB)", cfg.MaxUploadMB))
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return errBadRequest("falha ao receber o arquivo")
	}
	if int64(len(data)) > maxBytes {
		return errBadRequest(fmt.Sprintf("arquivo muito grande (máximo %d MB)", cfg.MaxUploadMB))
	}
	if len(data) < 1024 {
		return errBadRequest("arquivo vazio ou inválido")
	}

	title := truncate(headerText(r, "X-Title"), 120)
	if title == "" {
		title = strings.TrimSuffix(filename, path.Ext(filename))
	}
	id := newID()
	s := &Song{
		ID: id, UserID: u.ID, Title: title, Artist: truncate(headerText(r, "X-Artist"), 120),
		Status: StatusUploaded, Source: "upload", OriginalKey: "originals/" + id + ext, OriginalName: filename,
		ContentType: ctype, SizeBytes: int64(len(data)), Stems: []string{}, CreatedAt: nowMs(), UpdatedAt: nowMs(),
	}
	b, err := bucket()
	if err != nil {
		return err
	}
	if _, err := b.Put(s.OriginalKey, io.NopCloser(bytes.NewReader(data)), &r2.PutOptions{
		HTTPMetadata: r2.HTTPMetadata{ContentType: ctype},
	}); err != nil {
		return err
	}
	data = nil
	if err := a.store.CreateSong(r.Context(), s); err != nil {
		return err
	}
	base := cfg.baseURL(requestScheme(r), r.Host)
	if err := a.startSeparation(r.Context(), s, base); err != nil {
		log.Printf("start separation %s: %v", s.ID, err)
	}
	writeJSON(w, http.StatusCreated, map[string]any{"song": toSongJSON(s, base, cfg)})
	return nil
}

func (a *App) updateSong(w http.ResponseWriter, r *http.Request) error {
	cfg := loadConfig()
	s, err := a.ownedSong(r)
	if err != nil {
		return err
	}
	var in struct {
		Title  *string  `json:"title"`
		Artist *string  `json:"artist"`
		BPM    *float64 `json:"bpm"`
		Key    *string  `json:"key"`
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	if in.Title != nil {
		t := truncate(strings.TrimSpace(*in.Title), 120)
		if t == "" {
			return errBadRequest("título não pode ficar vazio")
		}
		s.Title = t
	}
	if in.Artist != nil {
		s.Artist = truncate(strings.TrimSpace(*in.Artist), 120)
	}
	if in.BPM != nil && *in.BPM >= 0 && *in.BPM < 400 {
		s.BPM = *in.BPM
	}
	if in.Key != nil {
		s.MusicalKey = truncate(strings.TrimSpace(*in.Key), 12)
	}
	if err := a.store.SaveSong(r.Context(), s); err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"song": toSongJSON(s, cfg.baseURL(requestScheme(r), r.Host), cfg)})
	return nil
}

func (a *App) deleteSong(w http.ResponseWriter, r *http.Request) error {
	s, err := a.ownedSong(r)
	if err != nil {
		return err
	}
	a.removeSongFiles(r.Context(), s)
	if err := a.store.DeleteSong(r.Context(), s.ID); err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

func (a *App) retrySong(w http.ResponseWriter, r *http.Request) error {
	cfg := loadConfig()
	s, err := a.ownedSong(r)
	if err != nil {
		return err
	}
	if s.Status != StatusFailed && s.Status != StatusUploaded {
		return errConflict("esta música não está com falha")
	}
	base := cfg.baseURL(requestScheme(r), r.Host)
	s.Restarts = 0
	if s.OriginalKey == "" && s.Source == "youtube" {
		// o download nunca terminou: coloca na fila de novo
		if err := a.enqueueYouTube(r.Context(), []*Song{s}); err != nil {
			return err
		}
	} else if err := a.startSeparation(r.Context(), s, base); err != nil {
		log.Printf("retry %s: %v", s.ID, err)
	}
	writeJSON(w, http.StatusOK, map[string]any{"song": toSongJSON(s, base, cfg)})
	return nil
}

// POST /v1/songs/retry-failed — tenta de novo todas as músicas com falha do usuário.
// Downloads vão juntos para a fila do YouTube; as já baixadas voltam para a fila do separador.
func (a *App) retryFailedSongs(w http.ResponseWriter, r *http.Request) error {
	cfg := loadConfig()
	u := currentUser(r)
	songs, err := a.store.SongsByUser(r.Context(), u.ID)
	if err != nil {
		return err
	}
	base := cfg.baseURL(requestScheme(r), r.Host)
	downloads, separations := []*Song{}, []*Song{}
	for _, s := range songs {
		if s.Status != StatusFailed || len(downloads)+len(separations) >= maxRetryBatch {
			continue
		}
		s.Restarts = 0
		if s.OriginalKey == "" && s.Source == "youtube" {
			downloads = append(downloads, s)
		} else if s.OriginalKey != "" {
			separations = append(separations, s)
		}
	}
	if len(downloads) > 0 {
		if err := a.enqueueYouTube(r.Context(), downloads); err != nil {
			return err
		}
	}
	if len(separations) > 0 {
		if cfg.Separator == "container" {
			if err := a.enqueueSeparations(r.Context(), separations, base); err != nil {
				log.Printf("retry-failed: %v", err)
			}
		} else {
			for _, s := range separations {
				if err := a.startSeparation(r.Context(), s, base); err != nil {
					log.Printf("retry-failed %s: %v", s.ID, err)
				}
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"retried": len(downloads) + len(separations)})
	return nil
}

func (a *App) removeSongFiles(ctx context.Context, s *Song) {
	cfg := loadConfig()
	a.removeRenders(ctx, s.ID)
	if (s.Status == StatusProcessing) && cfg.Separator == "replicate" && s.PredictionID != "" && cfg.ReplicateToken != "" {
		rep := &Replicate{token: cfg.ReplicateToken, model: cfg.ReplicateModel, version: cfg.ReplicateVersion}
		_ = rep.Cancel(ctx, s.PredictionID)
	}
	b, err := bucket()
	if err != nil {
		return
	}
	if s.OriginalKey != "" {
		_ = b.Delete(s.OriginalKey)
	}
	for _, name := range stemOrder {
		_ = b.Delete(stemKey(s.ID, name))
	}
}

// ---------- separation pipeline ----------

func isPublicBase(base string) bool {
	return strings.HasPrefix(base, "https://") && !strings.Contains(base, "localhost") && !strings.Contains(base, "127.0.0.1")
}

// startSeparation kicks off the stem separation job for a song.
func (a *App) startSeparation(ctx context.Context, s *Song, base string) error {
	cfg := loadConfig()
	s.Error = ""
	s.Detail = ""
	s.Progress = 0
	s.Stems = []string{}
	switch cfg.Separator {
	case "container":
		// Demucs no Cloudflare Container (via esdras-ytdl); o resultado chega em /v1/internal/separation-result.
		return a.enqueueSeparations(ctx, []*Song{s}, base)
	case "mock":
		// Somente para desenvolvimento local: não separa de verdade, copia o original para cada faixa.
		s.PredictionID = "mock"
		s.Status = StatusProcessing
	default:
		if cfg.ReplicateToken == "" {
			s.Status = StatusFailed
			s.Error = "Separação indisponível: REPLICATE_API_TOKEN não configurado no servidor."
			return a.store.SaveSong(ctx, s)
		}
		rep := &Replicate{token: cfg.ReplicateToken, model: cfg.ReplicateModel, version: cfg.ReplicateVersion}
		audioURL := core.SignedFileURL(base, cfg.SigningSecret, s.OriginalKey, 6*time.Hour)
		webhook := ""
		if isPublicBase(base) {
			webhook = base + "/v1/webhooks/replicate?song=" + s.ID + "&sig=" + core.SignWebhook(cfg.SigningSecret, s.ID)
		}
		p, err := rep.CreatePrediction(ctx, audioURL, cfg.DemucsModel, webhook)
		if err != nil {
			s.Status = StatusFailed
			s.Error = "Não foi possível iniciar a separação. Tente novamente."
			_ = a.store.SaveSong(ctx, s)
			return err
		}
		s.PredictionID = p.ID
		s.Status = StatusProcessing
	}
	return a.store.SaveSong(ctx, s)
}

// enqueueSeparations põe várias músicas na fila do separador (Container) de uma vez só.
func (a *App) enqueueSeparations(ctx context.Context, songs []*Song, base string) error {
	cfg := loadConfig()
	jobs := make([]any, 0, len(songs))
	for _, s := range songs {
		s.PredictionID = "container"
		s.Status = StatusProcessing
		s.Error = ""
		s.Detail = "Na fila para separar"
		s.Progress = 0
		s.Stems = []string{}
		if err := a.store.SaveSong(ctx, s); err != nil {
			return err
		}
		jobs = append(jobs, map[string]any{
			"type":   "separate",
			"songId": s.ID,
			// o separador pode esperar horas na fila numa playlist grande: o link precisa durar
			"url": core.SignedFileURL(base, cfg.SigningSecret, s.OriginalKey, 12*time.Hour),
		})
	}
	res, err := ytdlCall(ctx, "/enqueue", map[string]any{"jobs": jobs})
	if err == nil {
		defer res.Body.Close()
		if res.StatusCode >= 300 {
			b, _ := io.ReadAll(res.Body)
			err = fmt.Errorf("enqueue separate: %d %s", res.StatusCode, b)
		}
	}
	if err != nil {
		for _, s := range songs {
			s.Status = StatusFailed
			s.Error = "Não foi possível iniciar a separação. Tente novamente."
			s.Detail = ""
			_ = a.store.SaveSong(ctx, s)
		}
		return err
	}
	return nil
}

// syncSong updates a processing song from the separation provider.
// If pred is nil it is fetched from the provider.
func (a *App) syncSong(ctx context.Context, s *Song, pred *core.Prediction) error {
	cfg := loadConfig()
	if s.Status == StatusFinalizing && nowMs()-s.UpdatedAt < 3*60*1000 {
		return nil // outro processo está copiando as faixas
	}
	if s.PredictionID == "container" {
		return nil // progresso e resultado chegam por callback do esdras-ytdl
	}
	if s.PredictionID == "mock" {
		if nowMs()-s.UpdatedAt < 4000 {
			s.Progress = 50
			return nil
		}
		return a.finalize(ctx, s, nil)
	}
	if pred == nil {
		rep := &Replicate{token: cfg.ReplicateToken, model: cfg.ReplicateModel, version: cfg.ReplicateVersion}
		p, err := rep.GetPrediction(ctx, s.PredictionID)
		if err != nil {
			return err
		}
		pred = p
	}
	switch pred.Status {
	case "succeeded":
		return a.finalize(ctx, s, pred.Outputs())
	case "failed", "canceled":
		s.Status = StatusFailed
		s.Error = "A separação falhou. Verifique se o arquivo é uma música válida e tente novamente."
		if t := pred.ErrorText(); t != "" {
			log.Printf("prediction %s failed: %s", pred.ID, t)
		}
		return a.store.SaveSong(ctx, s)
	default:
		if p := pred.Progress(); p > s.Progress && s.Status == StatusProcessing {
			s.Progress = p
			return a.store.SaveSong(ctx, s)
		}
	}
	return nil
}

// finalize copies stems into R2 and marks the song as succeeded.
// outputs == nil means mock mode (copy the original file).
func (a *App) finalize(ctx context.Context, s *Song, outputs map[string]string) error {
	ok, err := a.store.ClaimFinalize(ctx, s.ID)
	if err != nil || !ok {
		return err
	}
	s.Status = StatusFinalizing
	b, err := bucket()
	if err != nil {
		return err
	}
	stems := []string{}
	for _, name := range stemOrder {
		var body io.ReadCloser
		if outputs == nil {
			obj, err := b.Get(s.OriginalKey)
			if err != nil || obj == nil {
				return a.failFinalize(ctx, s, fmt.Errorf("original ausente: %v", err))
			}
			body = io.NopCloser(obj.Body)
		} else {
			u, ok := outputs[name]
			if !ok {
				continue
			}
			req, err := fetch.NewRequest(ctx, http.MethodGet, u, nil)
			if err != nil {
				return a.failFinalize(ctx, s, err)
			}
			res, err := fetch.NewClient().Do(req, nil)
			if err != nil {
				return a.failFinalize(ctx, s, err)
			}
			if res.StatusCode != http.StatusOK {
				res.Body.Close()
				return a.failFinalize(ctx, s, fmt.Errorf("download %s: status %d", name, res.StatusCode))
			}
			body = res.Body
		}
		_, err := b.Put(stemKey(s.ID, name), body, &r2.PutOptions{HTTPMetadata: r2.HTTPMetadata{ContentType: "audio/mpeg"}})
		body.Close()
		if err != nil {
			return a.failFinalize(ctx, s, err)
		}
		stems = append(stems, name)
	}
	if len(stems) == 0 {
		return a.failFinalize(ctx, s, fmt.Errorf("nenhuma faixa retornada"))
	}
	s.Stems = stems
	s.Status = StatusSucceeded
	s.Progress = 100
	s.Error = ""
	return a.store.SaveSong(ctx, s)
}

func (a *App) failFinalize(ctx context.Context, s *Song, cause error) error {
	log.Printf("finalize %s: %v", s.ID, cause)
	s.Status = StatusFailed
	s.Error = "Falha ao salvar as faixas separadas. Toque em tentar novamente."
	_ = a.store.SaveSong(ctx, s)
	return cause
}

// replicateWebhook receives completion events from Replicate.
func (a *App) replicateWebhook(w http.ResponseWriter, r *http.Request) error {
	cfg := loadConfig()
	songID := r.URL.Query().Get("song")
	if songID == "" || r.URL.Query().Get("sig") != core.SignWebhook(cfg.SigningSecret, songID) {
		return errUnauthorized("assinatura inválida")
	}
	var pred core.Prediction
	body, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	if err != nil || json.Unmarshal(body, &pred) != nil {
		return errBadRequest("payload inválido")
	}
	s, err := a.store.SongByID(r.Context(), songID)
	if err != nil {
		return err
	}
	if s == nil || s.PredictionID != pred.ID {
		writeJSON(w, http.StatusOK, map[string]any{"ignored": true})
		return nil
	}
	// Responde rápido e copia as faixas em segundo plano.
	cloudflare.WaitUntil(func() {
		if err := a.syncSong(context.Background(), s, &pred); err != nil {
			log.Printf("webhook sync %s: %v", s.ID, err)
		}
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

// getFile streams an R2 object if the signature is valid.
func (a *App) getFile(w http.ResponseWriter, r *http.Request) error {
	cfg := loadConfig()
	key := r.PathValue("key")
	q := r.URL.Query()
	if !core.VerifyFileSig(cfg.SigningSecret, key, q.Get("exp"), q.Get("sig")) {
		return errUnauthorized("link expirado ou inválido")
	}
	b, err := bucket()
	if err != nil {
		return err
	}
	// pedidos de trecho (Range): o navegador usa para pular para outro ponto do áudio
	if r.Header.Get("Range") != "" {
		head, err := b.Head(key)
		if err != nil {
			return err
		}
		if head == nil {
			return errNotFound("arquivo não encontrado")
		}
		ct := head.HTTPMetadata.ContentType
		if ct == "" {
			ct = "application/octet-stream"
		}
		if done, err := serveRange(w, r, key, int64(head.Size), ct, head.HTTPETag); done || err != nil {
			return err
		}
	}
	obj, err := b.Get(key)
	if err != nil {
		return err
	}
	if obj == nil || obj.Body == nil {
		return errNotFound("arquivo não encontrado")
	}
	ct := obj.HTTPMetadata.ContentType
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Content-Length", fmt.Sprint(obj.Size))
	w.Header().Set("Cache-Control", "private, max-age=3600")
	w.Header().Set("ETag", obj.HTTPETag)
	w.WriteHeader(http.StatusOK)
	_, err = io.Copy(w, obj.Body)
	return err
}
