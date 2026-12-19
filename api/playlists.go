package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"path"
	"strings"
)

// ---------- playlists ----------

// playlistRef diz em qual playlist (e em que lugar dela) uma música está.
type playlistRef struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Pos       int64  `json:"pos"`
	CreatedAt int64  `json:"createdAt"`
}

// UpsertPlaylist cria a playlist do usuário (ou atualiza o nome da que já existe) e devolve o id.
func (s *Store) UpsertPlaylist(ctx context.Context, userID, sourceID, title string) (string, error) {
	var id string
	err := s.db.QueryRowContext(ctx, `INSERT INTO playlists (id, user_id, source_id, title, created_at) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(user_id, source_id) DO UPDATE SET title = excluded.title RETURNING id`,
		newID(), userID, sourceID, title, nowMs()).Scan(&id)
	return id, err
}

func (s *Store) AddToPlaylist(ctx context.Context, playlistID, songID string, pos int64) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO playlist_songs (playlist_id, song_id, pos) VALUES (?, ?, ?)
		ON CONFLICT(playlist_id, song_id) DO UPDATE SET pos = excluded.pos`, playlistID, songID, pos)
	return err
}

// PlaylistsOf devolve, para cada música do usuário, as playlists em que ela está.
func (s *Store) PlaylistsOf(ctx context.Context, userID string) (map[string][]playlistRef, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT ps.song_id, p.id, p.title, ps.pos, p.created_at
		FROM playlists p JOIN playlist_songs ps ON ps.playlist_id = p.id
		WHERE p.user_id = ? ORDER BY p.created_at, p.id`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string][]playlistRef{}
	for rows.Next() {
		var song string
		var p playlistRef
		if err := rows.Scan(&song, &p.ID, &p.Title, &p.Pos, &p.CreatedAt); err != nil {
			return nil, err
		}
		out[song] = append(out[song], p)
	}
	return out, rows.Err()
}

// movePlaylists passa as playlists de um usuário para outro; se os dois têm a mesma, junta as músicas.
func movePlaylists(ctx context.Context, db execer, from, to string) error {
	if _, err := db.ExecContext(ctx, `INSERT OR IGNORE INTO playlist_songs (playlist_id, song_id, pos)
		SELECT b.id, ps.song_id, ps.pos FROM playlist_songs ps
		JOIN playlists a ON a.id = ps.playlist_id AND a.user_id = ?
		JOIN playlists b ON b.source_id = a.source_id AND b.user_id = ?`, from, to); err != nil {
		return err
	}
	// as repetidas ficam para trás e somem junto com o usuário antigo
	_, err := db.ExecContext(ctx, `UPDATE OR IGNORE playlists SET user_id = ? WHERE user_id = ?`, to, from)
	return err
}

// ---------- áudio baixado pelo app do Mac ----------

// waitingAudio diz se a música é de um vídeo cujo áudio ainda não chegou ao servidor.
func waitingAudio(s *Song) bool {
	return s.Source == "youtube" && s.OriginalKey == "" && (s.Status == StatusDownloading || s.Status == StatusFailed)
}

// POST /v1/songs/{id}/audio — o app do Mac baixou o vídeo pela conexão da pessoa (o YouTube bloqueia
// o IP do servidor) e entrega o áudio bruto no corpo. Header X-Filename: só a extensão importa.
func (a *App) deliverAudio(w http.ResponseWriter, r *http.Request) error {
	s, err := a.ownedSong(r)
	if err != nil {
		return err
	}
	ext := strings.ToLower(path.Ext(headerText(r, "X-Filename")))
	ctype, ok := allowedExt[ext]
	if !ok {
		return errBadRequest("formato de áudio não suportado")
	}
	if !waitingAudio(s) {
		return errConflict("esta música já tem áudio")
	}
	// chave própria: um download do servidor em andamento não pode apagar este arquivo
	key := "originals/" + s.ID + "-app-" + newID() + ext
	size, hash, err := a.files.Put(key, r.Body, int64(a.cfg.MaxUploadMB)<<20)
	if errors.Is(err, errTooLarge) {
		return errBadRequest("o áudio deste vídeo é grande demais")
	}
	if err != nil {
		log.Printf("áudio do app %s: %v", s.ID, err)
		return errBadRequest("falha ao receber o arquivo")
	}
	if size < 16<<10 {
		a.files.Delete(key)
		return errBadRequest("áudio incompleto")
	}
	// o áudio pode ter chegado por outro caminho (ou a música sido apagada) enquanto este subia
	cur, err := a.store.SongByID(r.Context(), s.ID)
	if err != nil || cur == nil || !waitingAudio(cur) {
		a.files.Delete(key)
		if err != nil {
			return err
		}
		return errConflict("esta música já tem áudio")
	}
	_ = a.store.DeleteJobsOf(r.Context(), cur.ID)
	if err := a.store.MarkClientAudio(r.Context(), cur.ID); err != nil {
		a.files.Delete(key)
		return err
	}
	cur.OriginalKey = key
	cur.OriginalName = truncate(cur.Title, 100) + ext
	cur.ContentType = ctype
	cur.SizeBytes = size
	cur.ContentHash = hash
	cur.Restarts = 0
	if err := a.startSeparation(r.Context(), cur); err != nil {
		log.Printf("iniciar separação %s: %v", cur.ID, err)
	}
	log.Printf("música %s (%s): áudio entregue pelo app do Mac (%d KB)", cur.ID, cur.SourceID, size>>10)
	writeJSON(w, http.StatusOK, map[string]any{"song": a.toSongJSON(cur, a.base(r), a.queueViewFor(r.Context(), cur))})
	return nil
}

// POST /v1/songs/{id}/audio-failed {message} — o app do Mac também não conseguiu (vídeo privado,
// removido...): para de tentar e mostra o motivo.
func (a *App) audioFailed(w http.ResponseWriter, r *http.Request) error {
	s, err := a.ownedSong(r)
	if err != nil {
		return err
	}
	var in struct {
		Message string `json:"message"`
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	if waitingAudio(s) && s.Status == StatusDownloading {
		_ = a.store.DeleteJobsOf(r.Context(), s.ID)
		a.failSong(r.Context(), s, strings.TrimSpace(in.Message), "Falha ao baixar do YouTube.")
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

func (s *Store) MarkClientAudio(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE songs SET client_audio = 1 WHERE id = ?`, id)
	return err
}

// InheritClientAudio: quem reaproveita áudio ou faixas vindos de um app herda a mesma restrição.
func (s *Store) InheritClientAudio(ctx context.Context, dst, donor string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE songs SET
		client_audio = MAX(client_audio, (SELECT client_audio FROM songs WHERE id = ?)),
		client_stems = (SELECT client_stems FROM songs WHERE id = ?) WHERE id = ?`, donor, donor, dst)
	return err
}
