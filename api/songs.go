package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/esdras/esdras-api/internal/core"
)

// stemOrder é a ordem de exibição das faixas produzidas pelo htdemucs_6s.
var stemOrder = []string{"vocals", "guitar", "drums", "bass", "piano", "other"}

const fileURLTTL = 12 * time.Hour

// maxRetryBatch limita quantas músicas com falha voltam para a fila num só pedido.
const maxRetryBatch = 150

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
	// Playlists só vem na lista da biblioteca (GET /v1/songs).
	Playlists []playlistRef `json:"playlists,omitempty"`
}

// queueView é a posição de cada música nas filas (quantas estão na frente).
type queueView struct{ separate, download map[string]int }

// queueViewFor consulta as filas só quando alguma das músicas está esperando.
func (a *App) queueViewFor(ctx context.Context, songs ...*Song) queueView {
	var qv queueView
	for _, s := range songs {
		if s.Status == StatusProcessing && qv.separate == nil {
			qv.separate, _ = a.store.QueuePositions(ctx, kindSeparate)
		}
		if s.Status == StatusDownloading && qv.download == nil {
			qv.download, _ = a.store.QueuePositions(ctx, kindDownload)
		}
	}
	return qv
}

func ahead(prefix string, n int) string {
	if n == 1 {
		return prefix + ": 1 música na frente"
	}
	return fmt.Sprintf("%s: %d músicas na frente", prefix, n)
}

func waitText(d time.Duration) string {
	if d >= 90*time.Second {
		return fmt.Sprintf("%d min", int((d+30*time.Second)/time.Minute))
	}
	return fmt.Sprintf("%d s", max(1, int(d/time.Second)))
}

func (a *App) toSongJSON(s *Song, base string, qv queueView) songJSON {
	out := songJSON{
		ID: s.ID, Title: s.Title, Artist: s.Artist, Status: s.Status, Progress: s.Progress, Error: s.Error, Detail: s.Detail,
		OriginalName: s.OriginalName, SizeBytes: s.SizeBytes, BPM: s.BPM, Key: s.MusicalKey,
		Source: s.Source, SourceID: s.SourceID, Thumbnail: s.Thumbnail, DurationSec: s.DurationSec,
		Stems: []stemJSON{}, CreatedAt: s.CreatedAt, UpdatedAt: s.UpdatedAt,
	}
	switch s.Status {
	case StatusProcessing:
		if n := qv.separate[s.ID]; n > 0 {
			out.Detail = ahead("Na fila do separador", n)
		}
	case StatusDownloading:
		switch left := a.downloadPause(); {
		case out.Detail != "":
		case left > 0:
			out.Detail = "O YouTube pediu uma pausa. Os downloads voltam em " + waitText(left) + "."
		case qv.download[s.ID] > 0:
			out.Detail = ahead("Na fila de download", qv.download[s.ID])
		}
	case StatusSucceeded:
		for _, name := range s.Stems {
			out.Stems = append(out.Stems, stemJSON{Name: name, URL: core.SignedFileURL(base, a.cfg.SigningSecret, stemKey(s.ID, name), fileURLTTL)})
		}
	}
	if s.OriginalKey != "" {
		out.OriginalURL = core.SignedFileURL(base, a.cfg.SigningSecret, s.OriginalKey, fileURLTTL)
	}
	return out
}

func (a *App) base(r *http.Request) string { return a.cfg.baseURL(requestScheme(r), r.Host) }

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
	songs, err := a.store.SongsByUser(r.Context(), currentUser(r).ID)
	if err != nil {
		return err
	}
	lists, err := a.store.PlaylistsOf(r.Context(), currentUser(r).ID)
	if err != nil {
		return err
	}
	base, qv := a.base(r), a.queueViewFor(r.Context(), songs...)
	out := make([]songJSON, 0, len(songs))
	for _, s := range songs {
		sj := a.toSongJSON(s, base, qv)
		sj.Playlists = lists[s.ID]
		out = append(out, sj)
	}
	writeJSON(w, http.StatusOK, map[string]any{"songs": out})
	return nil
}

func (a *App) getSong(w http.ResponseWriter, r *http.Request) error {
	s, err := a.ownedSong(r)
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"song": a.toSongJSON(s, a.base(r), a.queueViewFor(r.Context(), s))})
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

// uploadSong recebe o áudio bruto no corpo do pedido e grava direto no disco, em fluxo:
// a memória usada não depende do tamanho do arquivo.
// Headers: Content-Type, X-Filename, X-Title, X-Artist (URL-encoded).
func (a *App) uploadSong(w http.ResponseWriter, r *http.Request) error {
	cfg := a.cfg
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
	tooLarge := errBadRequest(fmt.Sprintf("arquivo muito grande (máximo %d MB)", cfg.MaxUploadMB))
	if r.ContentLength > maxBytes {
		return tooLarge
	}
	id := newID()
	key := "originals/" + id + ext
	size, hash, err := a.files.Put(key, r.Body, maxBytes)
	if errors.Is(err, errTooLarge) {
		return tooLarge
	}
	if err != nil {
		log.Printf("upload %s: %v", id, err)
		return errBadRequest("falha ao receber o arquivo")
	}
	if size < 1024 {
		a.files.Delete(key)
		return errBadRequest("arquivo vazio ou inválido")
	}

	title := truncate(headerText(r, "X-Title"), 120)
	if title == "" {
		title = strings.TrimSuffix(filename, path.Ext(filename))
	}
	now := nowMs()
	s := &Song{
		ID: id, UserID: u.ID, Title: title, Artist: truncate(headerText(r, "X-Artist"), 120),
		Status: StatusUploaded, Source: "upload", OriginalKey: key, OriginalName: filename,
		ContentType: ctype, SizeBytes: size, ContentHash: hash, Stems: []string{}, CreatedAt: now, UpdatedAt: now,
	}
	if err := a.store.CreateSong(r.Context(), s); err != nil {
		a.files.Delete(key)
		return err
	}
	if err := a.startSeparation(r.Context(), s); err != nil {
		log.Printf("iniciar separação %s: %v", s.ID, err)
	}
	writeJSON(w, http.StatusCreated, map[string]any{"song": a.toSongJSON(s, a.base(r), a.queueViewFor(r.Context(), s))})
	return nil
}

func (a *App) updateSong(w http.ResponseWriter, r *http.Request) error {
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
	if err := a.store.SaveSongMeta(r.Context(), s); err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"song": a.toSongJSON(s, a.base(r), a.queueViewFor(r.Context(), s))})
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

// requeue recoloca uma música com falha no ponto certo: baixar de novo ou só separar.
func (a *App) requeue(ctx context.Context, s *Song) error {
	s.Restarts = 0
	if s.OriginalKey != "" && a.files.Exists(s.OriginalKey) {
		return a.startSeparation(ctx, s)
	}
	if s.Source == "youtube" && s.SourceID != "" {
		s.OriginalKey = ""
		return a.enqueueYouTube(ctx, []*Song{s})
	}
	s.Status = StatusFailed
	s.Error = "O arquivo original não está mais no servidor. Envie a música de novo."
	return a.store.SaveSong(ctx, s)
}

func (a *App) retrySong(w http.ResponseWriter, r *http.Request) error {
	s, err := a.ownedSong(r)
	if err != nil {
		return err
	}
	if s.Status != StatusFailed && s.Status != StatusUploaded {
		return errConflict("esta música não está com falha")
	}
	if err := a.requeue(r.Context(), s); err != nil {
		var ae *apiError
		if errors.As(err, &ae) {
			return ae
		}
		log.Printf("tentar de novo %s: %v", s.ID, err)
	}
	writeJSON(w, http.StatusOK, map[string]any{"song": a.toSongJSON(s, a.base(r), a.queueViewFor(r.Context(), s))})
	return nil
}

// POST /v1/songs/retry-failed — tenta de novo todas as músicas com falha do usuário.
func (a *App) retryFailedSongs(w http.ResponseWriter, r *http.Request) error {
	songs, err := a.store.SongsByUser(r.Context(), currentUser(r).ID)
	if err != nil {
		return err
	}
	retried := 0
	// da mais antiga para a mais nova, para a fila seguir a ordem da biblioteca
	for i := len(songs) - 1; i >= 0 && retried < maxRetryBatch; i-- {
		s := songs[i]
		if s.Status != StatusFailed {
			continue
		}
		if err := a.requeue(r.Context(), s); err != nil {
			log.Printf("retry-failed %s: %v", s.ID, err)
			continue
		}
		if s.Status != StatusFailed {
			retried++
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"retried": retried})
	return nil
}

func (a *App) removeSongFiles(ctx context.Context, s *Song) {
	_ = a.store.DeleteJobsOf(ctx, s.ID)
	if s.Status == StatusProcessing {
		a.cancelSeparation(s.ID)
	}
	a.removeRenders(ctx, s.ID)
	if s.OriginalKey != "" {
		a.files.Delete(s.OriginalKey)
	}
	a.files.DeleteTree("stems/" + s.ID)
	a.files.DeleteTree("mixes/" + s.ID)
}

// ---------- separação ----------

// startSeparation põe a música na fila do separador — ou, se o mesmo áudio já foi separado
// antes (por qualquer usuário), reaproveita as faixas na hora, sem gastar CPU.
func (a *App) startSeparation(ctx context.Context, s *Song) error {
	if ok, err := a.tryClone(ctx, s); err != nil {
		log.Printf("reaproveitar %s: %v", s.ID, err)
	} else if ok {
		return nil
	}
	s.Status = StatusProcessing
	s.Error = ""
	s.Detail = ""
	s.Progress = 0
	s.Stems = []string{}
	if err := a.store.SaveSong(ctx, s); err != nil {
		return err
	}
	if err := a.queue.Enqueue(ctx, kindSeparate, s.ID, s.UserID, "{}", 0); err != nil {
		s.Status = StatusFailed
		s.Error = "Não foi possível iniciar a separação. Tente novamente."
		_ = a.store.SaveSong(ctx, s)
		return err
	}
	return nil
}

// tryClone copia (por hard link) o original e as faixas de uma música idêntica já separada.
func (a *App) tryClone(ctx context.Context, dst *Song) (bool, error) {
	donor, err := a.store.FindDonor(ctx, dst)
	if err != nil || donor == nil || len(donor.Stems) == 0 {
		return false, err
	}
	for _, name := range donor.Stems {
		if !a.files.Exists(stemKey(donor.ID, name)) {
			return false, nil
		}
	}
	linkedOriginal := false
	if dst.OriginalKey == "" {
		if donor.OriginalKey == "" || !a.files.Exists(donor.OriginalKey) {
			return false, nil
		}
		ext := path.Ext(donor.OriginalKey)
		key := "originals/" + dst.ID + ext
		if err := a.files.Link(donor.OriginalKey, key); err != nil {
			return false, err
		}
		linkedOriginal = true
		dst.OriginalKey = key
		dst.OriginalName = truncate(dst.Title, 100) + ext
		dst.ContentType = donor.ContentType
		dst.SizeBytes = donor.SizeBytes
		dst.ContentHash = donor.ContentHash
	}
	for _, name := range donor.Stems {
		if err := a.files.Link(stemKey(donor.ID, name), stemKey(dst.ID, name)); err != nil {
			a.files.DeleteTree("stems/" + dst.ID)
			if linkedOriginal {
				a.files.Delete(dst.OriginalKey)
				dst.OriginalKey = ""
			}
			return false, err
		}
	}
	if err := a.store.InheritClientAudio(ctx, dst.ID, donor.ID); err != nil {
		return false, err
	}
	dst.Stems = append([]string{}, donor.Stems...)
	dst.Status = StatusSucceeded
	dst.Progress = 100
	dst.Error = ""
	dst.Detail = ""
	dst.Restarts = 0
	if dst.DurationSec == 0 {
		dst.DurationSec = donor.DurationSec
	}
	if err := a.store.SaveSong(ctx, dst); err != nil {
		return false, err
	}
	_ = a.store.FillSongAnalysis(ctx, dst.ID, donor.BPM, donor.MusicalKey)
	if dst.BPM == 0 {
		dst.BPM = donor.BPM
	}
	if dst.MusicalKey == "" {
		dst.MusicalKey = donor.MusicalKey
	}
	log.Printf("música %s reaproveitou as faixas de %s", dst.ID, donor.ID)
	return true, nil
}

// ---------- arquivos ----------

// getFile entrega um arquivo do disco se a assinatura do link for válida. O http.ServeContent
// cuida de Range (pular para outro ponto do áudio), If-None-Match e envia direto do disco.
func (a *App) getFile(w http.ResponseWriter, r *http.Request) error {
	key := r.PathValue("key")
	q := r.URL.Query()
	if !core.VerifyFileSig(a.cfg.SigningSecret, key, q.Get("exp"), q.Get("sig")) {
		return errUnauthorized("link expirado ou inválido")
	}
	f, st, err := a.files.Open(key)
	if errors.Is(err, fs.ErrNotExist) {
		return errNotFound("arquivo não encontrado")
	}
	if err != nil {
		return err
	}
	defer f.Close()
	h := w.Header()
	h.Set("Content-Type", contentTypeOf(key))
	h.Set("Cache-Control", "private, max-age=3600")
	h.Set("ETag", `"`+strconv.FormatInt(st.Size(), 36)+"-"+strconv.FormatInt(st.ModTime().UnixMilli(), 36)+`"`)
	http.ServeContent(w, r, "", st.ModTime(), f)
	return nil
}
