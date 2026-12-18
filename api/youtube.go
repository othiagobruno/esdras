package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net/http"
	"regexp"
	"strings"
	"time"
)

var videoIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{11}$`)

const (
	maxImportItems   = 100
	maxDownloadBytes = 300 << 20
)

var (
	// leaderWait: de quanto em quanto tempo uma música espera outra cópia idêntica ficar pronta.
	leaderWait = 20 * time.Second
	// pausa geral dos downloads depois de uma falha temporária (ver pauseDownloads)
	pauseYouTube = time.Minute
	pauseOther   = 20 * time.Second
)

var errYTDLMissing = &apiError{Status: http.StatusServiceUnavailable, Code: "youtube_unavailable",
	Message: "A importação do YouTube não está configurada no servidor."}

// ---------- serviço de mídia (yt-dlp + ffmpeg) ----------

// mediaError é um erro devolvido pelo serviço de mídia.
type mediaError struct {
	Status    int    `json:"-"`
	Message   string `json:"error"`
	Reason    string `json:"reason"`
	Retryable bool   `json:"retryable"`
}

func (e *mediaError) Error() string {
	return fmt.Sprintf("mídia %d (%s): %s", e.Status, e.Reason, e.Message)
}

// mediaCall envia um pedido JSON ao serviço de mídia pela rede privada. Com resposta 200 devolve
// a resposta aberta (o corpo é lido em fluxo por quem chamou); senão, um *mediaError.
func (a *App) mediaCall(ctx context.Context, path string, body any) (*http.Response, error) {
	if a.cfg.MediaURL == "" {
		return nil, errYTDLMissing
	}
	b, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.cfg.MediaURL+path, bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if a.cfg.InternalToken != "" {
		req.Header.Set("X-Internal-Token", a.cfg.InternalToken)
	}
	res, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode == http.StatusOK {
		return res, nil
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	me := &mediaError{Retryable: res.StatusCode >= 500}
	_ = json.Unmarshal(data, me)
	me.Status = res.StatusCode
	return nil, me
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
	ctx, cancel := context.WithTimeout(r.Context(), 100*time.Second)
	defer cancel()
	res, err := a.mediaCall(ctx, "/resolve", map[string]string{"url": in.URL})
	if err != nil {
		var ae *apiError
		if errors.As(err, &ae) {
			return ae
		}
		var me *mediaError
		if errors.As(err, &me) {
			msg, status := me.Message, http.StatusServiceUnavailable
			if msg == "" {
				msg = "não foi possível ler este link"
			}
			// só erros "do link" passam adiante; o resto é problema nosso (e um 401 deslogaria o app)
			switch me.Status {
			case http.StatusBadRequest, http.StatusNotFound, http.StatusUnprocessableEntity:
				status = me.Status
			}
			return &apiError{Status: status, Code: "youtube_error", Message: msg}
		}
		log.Printf("resolver link: %v", err)
		return &apiError{Status: http.StatusServiceUnavailable, Code: "youtube_error", Message: "Serviço do YouTube indisponível. Tente novamente."}
	}
	defer res.Body.Close()
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, io.LimitReader(res.Body, 4<<20))
	return nil
}

type importItem struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Artist      string `json:"artist"`
	DurationSec int64  `json:"durationSec"`
}

// POST /v1/youtube/import {items: [...]}
func (a *App) youtubeImport(w http.ResponseWriter, r *http.Request) error {
	u := currentUser(r)
	var in struct {
		Items    []importItem `json:"items"`
		Playlist *struct {
			ID    string `json:"id"`
			Title string `json:"title"`
		} `json:"playlist"`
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
	if a.cfg.MediaURL == "" {
		return errYTDLMissing
	}
	existing, err := a.store.SongsByUser(r.Context(), u.ID)
	if err != nil {
		return err
	}
	have := map[string]bool{}
	known := map[string]*Song{} // vídeo -> música que já está na biblioteca
	for _, s := range existing {
		if s.Source != "youtube" {
			continue
		}
		if s.Status != StatusFailed {
			have[s.SourceID] = true
			known[s.SourceID] = s
		} else if known[s.SourceID] == nil {
			known[s.SourceID] = s
		}
	}
	playlistID := ""
	if in.Playlist != nil && in.Playlist.ID != "" {
		title := truncate(strings.TrimSpace(in.Playlist.Title), 120)
		if title == "" {
			title = "Playlist"
		}
		if playlistID, err = a.store.UpsertPlaylist(r.Context(), u.ID, truncate(in.Playlist.ID, 100), title); err != nil {
			return err
		}
	}
	// a música entra na playlist mesmo que já estivesse na biblioteca
	place := func(s *Song, pos int) error {
		if playlistID == "" {
			return nil
		}
		return a.store.AddToPlaylist(r.Context(), playlistID, s.ID, int64(pos))
	}
	created, requeued := []*Song{}, []*Song{}
	skipped := 0
	now := nowMs()
	for pos, it := range in.Items {
		if s := known[it.ID]; s != nil {
			if err := place(s, pos); err != nil {
				return err
			}
			if !have[it.ID] { // tinha falhado: tenta de novo em vez de criar outra igual
				have[it.ID] = true
				if err := a.requeue(r.Context(), s); err != nil {
					return err
				}
				requeued = append(requeued, s)
				continue
			}
		}
		if !videoIDRe.MatchString(it.ID) || have[it.ID] || it.DurationSec > int64(a.cfg.MaxDurationSec) {
			skipped++
			continue
		}
		have[it.ID] = true
		title := truncate(strings.TrimSpace(it.Title), 120)
		if title == "" {
			title = "Música do YouTube"
		}
		// +1 ms por item: a biblioteca mostra a playlist na ordem em que foi importada
		stamp := now + int64(len(created))
		s := &Song{
			ID: newID(), UserID: u.ID, Title: title, Artist: truncate(strings.TrimSpace(it.Artist), 120),
			Status: StatusDownloading, Source: "youtube", SourceID: it.ID,
			Thumbnail:   "https://i.ytimg.com/vi/" + it.ID + "/hqdefault.jpg",
			DurationSec: max(it.DurationSec, 0), ContentType: "audio/mp4", Stems: []string{}, CreatedAt: stamp, UpdatedAt: stamp,
		}
		if err := a.store.CreateSong(r.Context(), s); err != nil {
			return err
		}
		if err := place(s, pos); err != nil {
			return err
		}
		created = append(created, s)
	}
	if len(created) > 0 {
		if err := a.enqueueYouTube(r.Context(), created); err != nil {
			return err
		}
	}
	created = append(created, requeued...)
	base, qv := a.base(r), a.queueViewFor(r.Context(), created...)
	out := make([]songJSON, 0, len(created))
	for _, s := range created {
		out = append(out, a.toSongJSON(s, base, qv))
	}
	writeJSON(w, http.StatusCreated, map[string]any{"songs": out, "skipped": skipped})
	return nil
}

// enqueueYouTube põe as músicas na fila de download — ou, se o mesmo vídeo já foi separado antes
// (por qualquer usuário), entrega as faixas na hora, sem baixar nem separar de novo.
func (a *App) enqueueYouTube(ctx context.Context, songs []*Song) error {
	if a.cfg.MediaURL == "" {
		return errYTDLMissing
	}
	for _, s := range songs {
		if ok, err := a.tryClone(ctx, s); err != nil {
			log.Printf("reaproveitar %s: %v", s.ID, err)
		} else if ok {
			continue
		}
		fresh := s.Status == StatusDownloading && s.Error == "" && s.Detail == "" && s.Progress == 0
		s.Status = StatusDownloading
		s.Error = ""
		s.Detail = ""
		s.Progress = 0
		s.Stems = []string{}
		if !fresh { // acabou de ser criada assim: não precisa gravar de novo
			if err := a.store.SaveSong(ctx, s); err != nil {
				return err
			}
		}
		if err := a.queue.Enqueue(ctx, kindDownload, s.ID, s.UserID, "{}", 0); err != nil {
			s.Status = StatusFailed
			s.Error = "Não foi possível iniciar o download do YouTube."
			_ = a.store.SaveSong(ctx, s)
			return err
		}
	}
	return nil
}

// ---------- trabalho de download ----------

// Espera entre as tentativas de um mesmo download (com ±15% de variação).
var downloadBackoff = []time.Duration{45 * time.Second, 2 * time.Minute, 4 * time.Minute, 7 * time.Minute, 12 * time.Minute, 17 * time.Minute}

func jitter(d time.Duration) time.Duration {
	return time.Duration(float64(d) * (0.85 + 0.3*rand.Float64()))
}

// youtubeAsked diz se o motivo do erro é o YouTube segurando o servidor (e não uma falha nossa).
func youtubeAsked(reason string) bool {
	switch reason {
	case "rate_limited", "bot", "forbidden", "formats":
		return true
	}
	return false
}

// pauseDownloads segura TODA a fila de downloads por um tempo depois de uma falha temporária.
// Insistir logo em seguida com a próxima música só piora o bloqueio do YouTube; a pausa cresce
// enquanto as falhas se repetem e zera no primeiro download que dá certo.
func (a *App) pauseDownloads(reason string) time.Duration {
	streak := a.dlStreak.Add(1)
	var d time.Duration
	if youtubeAsked(reason) {
		d = min(pauseYouTube<<min(streak-1, 4), 10*pauseYouTube)
	} else {
		d = min(pauseOther*time.Duration(streak), 6*pauseOther)
	}
	d = jitter(d)
	if until := time.Now().Add(d).UnixMilli(); until > a.dlPause.Load() {
		a.dlPause.Store(until)
	}
	return d
}

// downloadPause devolve quanto falta para a fila de downloads voltar (0 = liberada).
func (a *App) downloadPause() time.Duration {
	if left := a.dlPause.Load() - nowMs(); left > 0 {
		return time.Duration(left) * time.Millisecond
	}
	return 0
}

func (a *App) runDownload(ctx context.Context, j *Job) outcome {
	s, err := a.store.SongByID(ctx, j.Ref)
	if err != nil {
		return retryIn(15*time.Second, j.Attempts)
	}
	if s == nil || s.Status != StatusDownloading {
		return done
	}
	if ok, err := a.tryClone(ctx, s); err != nil {
		log.Printf("reaproveitar %s: %v", s.ID, err)
	} else if ok {
		return done
	}
	// outra cópia do mesmo vídeo já está a caminho: espera e reaproveita, sem contar tentativa
	if busy, _ := a.store.SameAudioAhead(ctx, s, kindDownload); busy {
		return retryIn(leaderWait, j.Attempts)
	}
	// a outra cópia pode ter ficado pronta entre as duas consultas acima: confere de novo
	if ok, _ := a.tryClone(ctx, s); ok {
		return done
	}
	if left := a.downloadPause(); left > 0 {
		return retryIn(left+time.Duration(rand.IntN(1500))*time.Millisecond, j.Attempts)
	}
	if s.Detail != "" {
		_ = a.store.SetSongDetail(ctx, s.ID, StatusDownloading, "")
	}

	dctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	res, err := a.mediaCall(dctx, "/download", map[string]string{"id": s.SourceID})
	if err != nil {
		return a.downloadFailed(ctx, s, j, err)
	}
	defer res.Body.Close()
	ext := strings.ToLower(res.Header.Get("X-Ext"))
	ctype, ok := allowedExt["."+ext]
	if !ok {
		return a.downloadFailed(ctx, s, j, &mediaError{Status: 422, Message: "O YouTube entregou um formato de áudio que não conseguimos abrir.", Reason: "format"})
	}
	key := "originals/" + s.ID + "." + ext
	size, hash, err := a.files.Put(key, res.Body, maxDownloadBytes)
	if errors.Is(err, errTooLarge) {
		return a.downloadFailed(ctx, s, j, &mediaError{Status: 422, Message: "O áudio deste vídeo é grande demais.", Reason: "too_large"})
	}
	if err == nil && size < 16<<10 {
		a.files.Delete(key)
		err = errors.New("áudio incompleto")
	}
	if err != nil {
		return a.downloadFailed(ctx, s, j, err)
	}
	a.dlStreak.Store(0)

	// a música pode ter sido apagada enquanto baixava
	cur, err := a.store.SongByID(ctx, s.ID)
	if err != nil || cur == nil || cur.Status != StatusDownloading {
		a.files.Delete(key)
		return done
	}
	cur.OriginalKey = key
	cur.ContentType = ctype
	cur.SizeBytes = size
	cur.ContentHash = hash
	cur.OriginalName = truncate(cur.Title, 100) + "." + ext
	cur.Detail = ""
	if cur.DurationSec == 0 {
		var meta struct {
			DurationSec int64 `json:"durationSec"`
		}
		if raw, err := base64.StdEncoding.DecodeString(res.Header.Get("X-Meta")); err == nil {
			_ = json.Unmarshal(raw, &meta)
		}
		cur.DurationSec = max(meta.DurationSec, 0)
	}
	if err := a.startSeparation(ctx, cur); err != nil {
		log.Printf("iniciar separação %s: %v", cur.ID, err)
	}
	return done
}

// downloadFailed decide entre desistir (erro definitivo ou tentativas esgotadas) e tentar de novo
// mais tarde, explicando a espera para quem está olhando o app.
func (a *App) downloadFailed(ctx context.Context, s *Song, j *Job, err error) outcome {
	if ctx.Err() != nil {
		return done // o servidor está parando: o trabalho volta à fila na próxima partida
	}
	reason, msg, permanent := "network", "", false
	var me *mediaError
	var ae *apiError
	switch {
	case errors.As(err, &me):
		reason, msg = me.Reason, me.Message
		permanent = !me.Retryable || me.Status == http.StatusUnprocessableEntity || me.Status == http.StatusBadRequest
	case errors.As(err, &ae):
		msg, permanent = ae.Message, true
	}
	attempt := j.Attempts + 1
	log.Printf("download %s (%s) falhou na tentativa %d: %v", s.ID, s.SourceID, attempt, err)
	if permanent || attempt >= a.cfg.DownloadMaxAttempts {
		if !permanent {
			msg = "O YouTube não liberou o download depois de várias tentativas. Tente de novo mais tarde."
			if reason == "bot" {
				// o IP do servidor está marcado: esperar não resolve, enviar o arquivo sim
				msg = "O YouTube bloqueou o download pelo servidor. Abra o Esdras no Mac, na mesma conta: ele baixa pela sua conexão."
			}
			a.pauseDownloads(reason)
		}
		if cur, err := a.store.SongByID(ctx, s.ID); err != nil || cur == nil || cur.Status != StatusDownloading {
			return done // o app do Mac entregou o áudio enquanto o servidor tentava
		}
		a.failSong(ctx, s, msg, "Falha ao baixar do YouTube.")
		return done
	}
	a.pauseDownloads(reason)
	delay := jitter(downloadBackoff[min(j.Attempts, len(downloadBackoff)-1)])
	detail := retryDetail(reason, int64(attempt+1), int64(a.cfg.DownloadMaxAttempts), int64(delay/time.Second))
	_ = a.store.SetSongDetail(ctx, s.ID, StatusDownloading, detail)
	return retryIn(delay, attempt)
}

// failSong marca a música como falha, com a mensagem mostrada no app.
func (a *App) failSong(ctx context.Context, s *Song, msg, fallback string) {
	if msg == "" {
		msg = fallback
	}
	cur, err := a.store.SongByID(ctx, s.ID)
	if err != nil || cur == nil {
		return
	}
	cur.Status = StatusFailed
	cur.Error = truncate(msg, 300)
	cur.Detail = ""
	if err := a.store.SaveSong(ctx, cur); err != nil {
		log.Printf("gravar falha de %s: %v", s.ID, err)
	}
}

// retryDetail monta a explicação mostrada enquanto o download espera uma nova tentativa.
func retryDetail(reason string, attempt, max, inSec int64) string {
	wait := "alguns segundos"
	switch {
	case inSec >= 90:
		wait = fmt.Sprintf("%d min", (inSec+30)/60)
	case inSec > 0:
		wait = fmt.Sprintf("%d s", inSec)
	}
	if reason == "bot" || reason == "rate_limited" {
		return "O YouTube bloqueou o download pelo servidor. Abra o Esdras no Mac, na mesma conta, para baixar agora."
	}
	cause := "O download falhou por um instante."
	if youtubeAsked(reason) {
		cause = "O YouTube pediu uma pausa."
	}
	if attempt > 0 && max > 0 {
		return fmt.Sprintf("%s Nova tentativa (%d de %d) em %s.", cause, attempt, max, wait)
	}
	return cause + " Nova tentativa em " + wait + "."
}
