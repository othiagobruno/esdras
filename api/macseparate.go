package main

import (
	"context"
	"errors"
	"io"
	"log"
	"net/http"
	"slices"
	"sync"
	"time"
)

// Separação no Mac do usuário. O app do Mac separa na GPU, muito mais rápido que a CPU do servidor,
// e envia as faixas prontas:
//
//	POST /v1/songs/{id}/separation                        pega a música (posse com prazo)
//	POST /v1/songs/{id}/separation/{lease}/renew          {progress} renova o prazo
//	POST /v1/songs/{id}/separation/{lease}/stems/{stem}   MP3 de uma faixa
//	POST /v1/songs/{id}/separation/{lease}/finish         {bpm, key, durationSec} conclui
//	POST /v1/songs/{id}/separation/{lease}/release        {unsupported} desiste: o servidor separa
//
// A posse mora no próprio trabalho da fila: ele fica "queued", com a posse em payload e run_at no fim
// do prazo. Se o Mac fechar, o prazo vence e o servidor pega o trabalho como outro qualquer.
var (
	leaseTTL      = 75 * time.Second
	macIdleAfter  = 90 * time.Second // sem sinal do Mac por esse tempo: o servidor volta a separar
	macDeferCheck = 20 * time.Second
)

const (
	leasePrefix = "mac:"
	// payload de um trabalho que o Mac tentou e devolveu: só o servidor pega
	serverOnly = "server"
)

// macWatch guarda quando o Mac de cada usuário deu o último sinal de que está separando.
type macWatch struct {
	mu   sync.Mutex
	seen map[string]time.Time
}

func (m *macWatch) touch(userID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.seen == nil {
		m.seen = map[string]time.Time{}
	}
	for id, at := range m.seen {
		if time.Since(at) > macIdleAfter {
			delete(m.seen, id)
		}
	}
	m.seen[userID] = time.Now()
}

func (m *macWatch) forget(userID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.seen, userID)
}

func (m *macWatch) active(userID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	at, ok := m.seen[userID]
	return ok && time.Since(at) < macIdleAfter
}

func macStemDir(songID, lease string) string { return "stems/" + songID + "/app-" + lease }
func macStemKey(songID, lease, name string) string {
	return macStemDir(songID, lease) + "/" + name + ".mp3"
}

// ---------- handlers ----------

func (a *App) claimSeparation(w http.ResponseWriter, r *http.Request) error {
	s, err := a.ownedSong(r)
	if err != nil {
		return err
	}
	if s.Status != StatusProcessing {
		return errConflict("esta música não está esperando separação")
	}
	reply := func(s *Song, lease string) error {
		writeJSON(w, http.StatusOK, map[string]any{"lease": lease, "ttlSec": int(leaseTTL.Seconds()),
			"song": a.toSongJSON(s, a.base(r), a.queueViewFor(r.Context(), s))})
		return nil
	}
	if s.OriginalKey == "" || !a.files.Exists(s.OriginalKey) {
		return errConflict("o áudio desta música não está no servidor")
	}
	lease := newID()
	ok, err := a.store.LeaseSeparation(r.Context(), s.ID, leasePrefix+lease, leaseTTL)
	if err != nil {
		return err
	}
	if !ok {
		return errConflict("esta música já está sendo separada")
	}
	a.macs.touch(s.UserID)
	a.cancelSeparation(s.ID) // se o servidor já tinha começado, larga
	if ok, err := a.tryClone(r.Context(), s); err != nil {
		log.Printf("reaproveitar %s: %v", s.ID, err)
	} else if ok {
		_, _ = a.store.EndLease(r.Context(), s.ID, leasePrefix+lease)
		return reply(s, "")
	}
	s.Progress = 0
	_ = a.store.SetSongProgress(r.Context(), s.ID, StatusProcessing, 0)
	return reply(s, lease)
}

// leasedSong confere a posse e renova o prazo.
func (a *App) leasedSong(r *http.Request) (*Song, string, error) {
	s, err := a.ownedSong(r)
	if err != nil {
		return nil, "", err
	}
	lease := r.PathValue("lease")
	ok, err := a.store.RenewLease(r.Context(), s.ID, leasePrefix+lease, leaseTTL)
	if err != nil {
		return nil, "", err
	}
	if !ok || s.Status != StatusProcessing {
		return nil, "", errConflict("a separação desta música passou para o servidor")
	}
	a.macs.touch(s.UserID)
	return s, lease, nil
}

func (a *App) renewSeparation(w http.ResponseWriter, r *http.Request) error {
	s, _, err := a.leasedSong(r)
	if err != nil {
		return err
	}
	var in struct {
		Progress int64 `json:"progress"`
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	_ = a.store.SetSongProgress(r.Context(), s.ID, StatusProcessing, min(max(in.Progress, 0), 99))
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

func (a *App) receiveStem(w http.ResponseWriter, r *http.Request) error {
	s, lease, err := a.leasedSong(r)
	if err != nil {
		return err
	}
	name := r.PathValue("stem")
	if !slices.Contains(stemOrder, name) {
		return errBadRequest("faixa desconhecida")
	}
	key := macStemKey(s.ID, lease, name)
	size, _, err := a.files.Put(key, r.Body, maxStemBytes)
	if errors.Is(err, errTooLarge) {
		return errBadRequest("faixa grande demais")
	}
	if err != nil {
		log.Printf("faixa %s de %s: %v", name, s.ID, err)
		return errBadRequest("falha ao receber a faixa")
	}
	if size < 1024 || !a.isMP3(key) {
		a.files.Delete(key)
		return errBadRequest("faixa inválida")
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

// isMP3 confere o começo do arquivo: quadro MPEG ou etiqueta ID3.
func (a *App) isMP3(key string) bool {
	f, _, err := a.files.Open(key)
	if err != nil {
		return false
	}
	defer f.Close()
	var h [3]byte
	if _, err := io.ReadFull(f, h[:]); err != nil {
		return false
	}
	return string(h[:]) == "ID3" || (h[0] == 0xFF && h[1]&0xE0 == 0xE0)
}

func (a *App) finishSeparation(w http.ResponseWriter, r *http.Request) error {
	s, lease, err := a.leasedSong(r)
	if err != nil {
		return err
	}
	var in struct {
		BPM         float64 `json:"bpm"`
		Key         string  `json:"key"`
		DurationSec float64 `json:"durationSec"`
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	for _, name := range stemOrder {
		if !a.files.Exists(macStemKey(s.ID, lease, name)) {
			return errBadRequest("falta a faixa " + name)
		}
	}
	// daqui em diante ninguém mais mexe nesta separação: nem o servidor, nem outro Mac.
	// Se algo falhar adiante, o vigia recoloca a música na fila.
	ctx := context.WithoutCancel(r.Context())
	if ok, err := a.store.EndLease(ctx, s.ID, leasePrefix+lease); err != nil {
		return err
	} else if !ok {
		return errConflict("a separação desta música passou para o servidor")
	}
	for _, name := range stemOrder {
		if err := a.files.Link(macStemKey(s.ID, lease, name), stemKey(s.ID, name)); err != nil {
			return err
		}
	}
	a.files.DeleteTree(macStemDir(s.ID, lease))
	if err := a.store.MarkClientStems(ctx, s.ID); err != nil {
		return err
	}
	cur, err := a.store.SongByID(ctx, s.ID)
	if err != nil {
		return err
	}
	if cur == nil { // apagada enquanto o Mac enviava
		a.files.DeleteTree("stems/" + s.ID)
		return errNotFound("música não encontrada")
	}
	if err := a.completeSong(ctx, cur, append([]string{}, stemOrder...), in.BPM, in.Key, in.DurationSec); err != nil {
		return err
	}
	log.Printf("música %s separada no Mac do usuário (%d s de áudio)", cur.ID, cur.DurationSec)
	if cur, err = a.store.SongByID(ctx, s.ID); err != nil || cur == nil {
		return errNotFound("música não encontrada")
	}
	writeJSON(w, http.StatusOK, map[string]any{"song": a.toSongJSON(cur, a.base(r), a.queueViewFor(ctx, cur))})
	return nil
}

func (a *App) releaseSeparation(w http.ResponseWriter, r *http.Request) error {
	s, lease, err := a.leasedSong(r)
	if err != nil {
		return err
	}
	var in struct {
		Unsupported bool `json:"unsupported"` // este Mac não separa: não espere por ele nas próximas
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	if in.Unsupported {
		a.macs.forget(s.UserID)
	}
	a.files.DeleteTree(macStemDir(s.ID, lease))
	if _, err := a.store.ReleaseLease(r.Context(), s.ID, leasePrefix+lease); err != nil {
		return err
	}
	_ = a.store.SetSongProgress(r.Context(), s.ID, StatusProcessing, 0)
	a.queue.poke(kindSeparate)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

// ---------- store ----------

func changed(res interface{ RowsAffected() (int64, error) }, err error) (bool, error) {
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// LeaseSeparation passa a separação para um Mac, mesmo que o servidor já tenha começado. Não vale
// se outro Mac está com ela (dentro do prazo) ou se um Mac já tentou e devolveu.
func (s *Store) LeaseSeparation(ctx context.Context, songID, lease string, ttl time.Duration) (bool, error) {
	now := nowMs()
	return changed(s.db.ExecContext(ctx, `UPDATE jobs SET state = 'queued', payload = ?, run_at = ?, updated_at = ?
		WHERE id = ? AND payload != ? AND (state = 'running' OR payload NOT LIKE ? OR run_at <= ?)`,
		lease, now+ttl.Milliseconds(), now, jobID(kindSeparate, songID), serverOnly, leasePrefix+"%", now))
}

func (s *Store) RenewLease(ctx context.Context, songID, lease string, ttl time.Duration) (bool, error) {
	now := nowMs()
	return changed(s.db.ExecContext(ctx, `UPDATE jobs SET run_at = ?, updated_at = ? WHERE id = ? AND state = 'queued' AND payload = ?`,
		now+ttl.Milliseconds(), now, jobID(kindSeparate, songID), lease))
}

// EndLease conclui o trabalho, se a posse ainda vale.
func (s *Store) EndLease(ctx context.Context, songID, lease string) (bool, error) {
	return changed(s.db.ExecContext(ctx, `DELETE FROM jobs WHERE id = ? AND state = 'queued' AND payload = ?`,
		jobID(kindSeparate, songID), lease))
}

// ReleaseLease devolve a música para o servidor, já.
func (s *Store) ReleaseLease(ctx context.Context, songID, lease string) (bool, error) {
	now := nowMs()
	return changed(s.db.ExecContext(ctx, `UPDATE jobs SET payload = ?, run_at = ?, updated_at = ? WHERE id = ? AND state = 'queued' AND payload = ?`,
		serverOnly, now, now, jobID(kindSeparate, songID), lease))
}

// SeparationIsOurs diz se o servidor ainda deve separar a música: ela existe, continua em
// separação e nenhum Mac a pegou no meio do caminho.
func (s *Store) SeparationIsOurs(ctx context.Context, songID string) (bool, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM songs s JOIN jobs j ON j.id = ? AND j.state = 'running'
		WHERE s.id = ? AND s.status = ?`, jobID(kindSeparate, songID), songID, StatusProcessing).Scan(&n)
	return n > 0, err
}

func (s *Store) MarkClientStems(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE songs SET client_stems = 1 WHERE id = ?`, id)
	return err
}
