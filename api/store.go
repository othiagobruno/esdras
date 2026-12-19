package main

import (
	"context"
	"database/sql"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"sort"
	"strings"
	"sync/atomic"

	_ "modernc.org/sqlite"
)

type User struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Email        string `json:"-"`
	PasswordHash string `json:"-"`
	CreatedAt    int64  `json:"createdAt"`
	FirebaseUID  string `json:"-"`
	AccountEmail string `json:"email"` // vazio = aparelho sem conta
}

type Song struct {
	ID       string
	UserID   string
	Title    string
	Artist   string
	Status   string
	Progress int64
	Error    string
	// Detail explica a etapa atual (nova tentativa do download...). Vazio quando não há o que dizer.
	Detail       string
	OriginalKey  string
	OriginalName string
	ContentType  string
	SizeBytes    int64
	ContentHash  string
	Stems        []string
	BPM          float64
	MusicalKey   string
	Source       string
	SourceID     string
	Thumbnail    string
	DurationSec  int64
	// Restarts conta quantas vezes o vigia recolocou a música na fila.
	Restarts  int64
	CreatedAt int64
	UpdatedAt int64
}

const (
	StatusUploaded    = "uploaded"
	StatusDownloading = "downloading"
	StatusProcessing  = "processing"
	StatusSucceeded   = "succeeded"
	StatusFailed      = "failed"
)

type Store struct {
	db        *sql.DB
	lastStamp atomic.Int64
}

//go:embed migrations/*.sql
var migrationFiles embed.FS

// openStore abre o SQLite em modo WAL (leituras não bloqueiam a escrita) e aplica as migrações.
func openStore(path string) (*Store, error) {
	q := url.Values{}
	q.Add("_pragma", "busy_timeout(10000)")
	q.Add("_pragma", "journal_mode(WAL)")
	q.Add("_pragma", "synchronous(NORMAL)")
	q.Add("_pragma", "foreign_keys(1)")
	// cache de páginas pequeno e fixo (≈4 MB por conexão): o banco é minúsculo
	q.Add("_pragma", "cache_size(-4000)")
	q.Add("_pragma", "temp_store(MEMORY)")
	q.Add("_txlock", "immediate")
	db, err := sql.Open("sqlite", "file:"+path+"?"+q.Encode())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)
	db.SetMaxIdleConns(2)
	s := &Store{db: db}
	if err := s.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) migrate() error {
	if _, err := s.db.Exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)`); err != nil {
		return err
	}
	entries, err := migrationFiles.ReadDir("migrations")
	if err != nil {
		return err
	}
	names := []string{}
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".sql") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	for _, name := range names {
		var n int
		if err := s.db.QueryRow(`SELECT COUNT(*) FROM schema_migrations WHERE name = ?`, name).Scan(&n); err != nil {
			return err
		}
		if n > 0 {
			continue
		}
		body, err := migrationFiles.ReadFile("migrations/" + name)
		if err != nil {
			return err
		}
		tx, err := s.db.Begin()
		if err != nil {
			return err
		}
		if _, err := tx.Exec(string(body)); err != nil {
			tx.Rollback()
			return fmt.Errorf("migração %s: %w", name, err)
		}
		if _, err := tx.Exec(`INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)`, name, nowMs()); err != nil {
			tx.Rollback()
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}

// ---------- users ----------

const userCols = `id, name, email, password_hash, created_at, COALESCE(firebase_uid, ''), account_email`

func (s *Store) CreateUser(ctx context.Context, u *User) error {
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO users (id, name, email, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		u.ID, u.Name, u.Email, u.PasswordHash, u.CreatedAt, u.CreatedAt)
	return err
}

func (s *Store) scanUser(row *sql.Row) (*User, error) {
	var u User
	if err := row.Scan(&u.ID, &u.Name, &u.Email, &u.PasswordHash, &u.CreatedAt, &u.FirebaseUID, &u.AccountEmail); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	return &u, nil
}

func (s *Store) UserByEmail(ctx context.Context, email string) (*User, error) {
	return s.scanUser(s.db.QueryRowContext(ctx, `SELECT `+userCols+` FROM users WHERE email = ?`, email))
}

func (s *Store) UserByID(ctx context.Context, id string) (*User, error) {
	return s.scanUser(s.db.QueryRowContext(ctx, `SELECT `+userCols+` FROM users WHERE id = ?`, id))
}

func (s *Store) UpdateUser(ctx context.Context, u *User) error {
	_, err := s.db.ExecContext(ctx,
		`UPDATE users SET name = ?, password_hash = ?, updated_at = ? WHERE id = ?`,
		u.Name, u.PasswordHash, nowMs(), u.ID)
	return err
}

func (s *Store) UserByFirebaseUID(ctx context.Context, uid string) (*User, error) {
	return s.scanUser(s.db.QueryRowContext(ctx, `SELECT `+userCols+` FROM users WHERE firebase_uid = ?`, uid))
}

// UserByDevice segue o vínculo aparelho → conta, se houver.
func (s *Store) UserByDevice(ctx context.Context, handle string) (*User, error) {
	var id string
	err := s.db.QueryRowContext(ctx, `SELECT user_id FROM device_links WHERE handle = ?`, handle).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return s.UserByEmail(ctx, handle)
	}
	if err != nil {
		return nil, err
	}
	return s.UserByID(ctx, id)
}

func (s *Store) LinkDevice(ctx context.Context, handle, userID string) error {
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO device_links (handle, user_id, created_at) VALUES (?, ?, ?)
		 ON CONFLICT(handle) DO UPDATE SET user_id = excluded.user_id`, handle, userID, nowMs())
	return err
}

func (s *Store) AttachAccount(ctx context.Context, userID, firebaseUID, email string) error {
	_, err := s.db.ExecContext(ctx,
		`UPDATE users SET firebase_uid = ?, account_email = ?, updated_at = ? WHERE id = ?`, firebaseUID, email, nowMs(), userID)
	return err
}

// MoveSongs passa as músicas de um usuário para outro (aparelho → conta).
func (s *Store) MoveSongs(ctx context.Context, from, to string) error {
	if _, err := s.db.ExecContext(ctx, `UPDATE songs SET user_id = ?, updated_at = ? WHERE user_id = ?`, to, nowMs(), from); err != nil {
		return err
	}
	if err := movePlaylists(ctx, s.db, from, to); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `UPDATE jobs SET owner = ? WHERE owner = ?`, to, from)
	return err
}

func (s *Store) DeleteUser(ctx context.Context, id string) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM jobs WHERE owner = ?`, id); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM queue_turns WHERE owner = ?`, id); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM songs WHERE user_id = ?`, id); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM device_links WHERE user_id = ?`, id); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM users WHERE id = ?`, id)
	return err
}

// ---------- songs ----------

const songCols = `id, user_id, title, artist, status, progress, error, detail, original_key, original_name,
	content_type, size_bytes, content_hash, stems, bpm, musical_key, source, source_id, thumbnail,
	duration_sec, restarts, created_at, updated_at`

type scanner interface{ Scan(dest ...any) error }

func scanSong(sc scanner) (*Song, error) {
	var s Song
	var stems string
	if err := sc.Scan(&s.ID, &s.UserID, &s.Title, &s.Artist, &s.Status, &s.Progress, &s.Error, &s.Detail,
		&s.OriginalKey, &s.OriginalName, &s.ContentType, &s.SizeBytes, &s.ContentHash, &stems,
		&s.BPM, &s.MusicalKey, &s.Source, &s.SourceID, &s.Thumbnail, &s.DurationSec, &s.Restarts,
		&s.CreatedAt, &s.UpdatedAt); err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(stems), &s.Stems)
	if s.Stems == nil {
		s.Stems = []string{}
	}
	return &s, nil
}

func (s *Store) querySongs(ctx context.Context, query string, args ...any) ([]*Song, error) {
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Song{}
	for rows.Next() {
		so, err := scanSong(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, so)
	}
	return out, rows.Err()
}

func (s *Store) CreateSong(ctx context.Context, so *Song) error {
	stems, _ := json.Marshal(so.Stems)
	_, err := s.db.ExecContext(ctx, `INSERT INTO songs (`+songCols+`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		so.ID, so.UserID, so.Title, so.Artist, so.Status, so.Progress, so.Error, so.Detail, so.OriginalKey, so.OriginalName,
		so.ContentType, so.SizeBytes, so.ContentHash, string(stems), so.BPM, so.MusicalKey, so.Source, so.SourceID,
		so.Thumbnail, so.DurationSec, so.Restarts, so.CreatedAt, so.UpdatedAt)
	return err
}

func (s *Store) SongByID(ctx context.Context, id string) (*Song, error) {
	so, err := scanSong(s.db.QueryRowContext(ctx, `SELECT `+songCols+` FROM songs WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return so, err
}

func (s *Store) SongsByUser(ctx context.Context, userID string) ([]*Song, error) {
	return s.querySongs(ctx, `SELECT `+songCols+` FROM songs WHERE user_id = ? ORDER BY created_at DESC LIMIT 500`, userID)
}

// SaveSong grava o estado do processamento (status, progresso, arquivos, faixas). Título, artista,
// BPM e tom ficam de fora: são editados pelo usuário e gravados por SaveSongMeta, para um
// trabalho em segundo plano não desfazer uma edição feita no meio do processamento.
func (s *Store) SaveSong(ctx context.Context, so *Song) error {
	stems, _ := json.Marshal(so.Stems)
	so.UpdatedAt = nowMs()
	_, err := s.db.ExecContext(ctx, `UPDATE songs SET status = ?, progress = ?, error = ?, detail = ?,
		stems = ?, original_key = ?, original_name = ?, content_type = ?, size_bytes = ?, content_hash = ?,
		duration_sec = ?, restarts = ?, updated_at = ? WHERE id = ?`,
		so.Status, so.Progress, so.Error, so.Detail, string(stems), so.OriginalKey, so.OriginalName,
		so.ContentType, so.SizeBytes, so.ContentHash, so.DurationSec, so.Restarts, so.UpdatedAt, so.ID)
	return err
}

// SaveSongMeta grava o que o usuário edita.
func (s *Store) SaveSongMeta(ctx context.Context, so *Song) error {
	so.UpdatedAt = nowMs()
	_, err := s.db.ExecContext(ctx, `UPDATE songs SET title = ?, artist = ?, bpm = ?, musical_key = ?, updated_at = ? WHERE id = ?`,
		so.Title, so.Artist, so.BPM, so.MusicalKey, so.UpdatedAt, so.ID)
	return err
}

// FillSongAnalysis preenche BPM e tom detectados, sem passar por cima do que o usuário já definiu.
func (s *Store) FillSongAnalysis(ctx context.Context, id string, bpm float64, key string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE songs SET
		bpm = CASE WHEN bpm = 0 THEN ? ELSE bpm END,
		musical_key = CASE WHEN musical_key = '' THEN ? ELSE musical_key END
		WHERE id = ?`, bpm, key, id)
	return err
}

// SetSongProgress atualiza só o progresso (e serve de sinal de vida) enquanto a música processa.
func (s *Store) SetSongProgress(ctx context.Context, id, status string, progress int64) error {
	_, err := s.db.ExecContext(ctx, `UPDATE songs SET progress = ?, updated_at = ? WHERE id = ? AND status = ?`,
		progress, nowMs(), id, status)
	return err
}

func (s *Store) SetSongDetail(ctx context.Context, id, status, detail string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE songs SET detail = ?, updated_at = ? WHERE id = ? AND status = ?`,
		detail, nowMs(), id, status)
	return err
}

func (s *Store) DeleteSong(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM songs WHERE id = ?`, id)
	return err
}

// FindDonor procura uma música já separada com o mesmo áudio (mesmo vídeo do YouTube ou mesmo
// sha256), de qualquer usuário, para reaproveitar as faixas em vez de separar de novo.
func (s *Store) FindDonor(ctx context.Context, so *Song) (*Song, error) {
	conds, args := []string{}, []any{StatusSucceeded, so.ID}
	if so.Source == "youtube" && so.SourceID != "" {
		conds = append(conds, `(source = 'youtube' AND source_id = ? AND (client_audio = 0 OR user_id = ?))`)
		args = append(args, so.SourceID, so.UserID)
	}
	if so.ContentHash != "" {
		conds = append(conds, `content_hash = ?`)
		args = append(args, so.ContentHash)
	}
	if len(conds) == 0 {
		return nil, nil
	}
	args = append(args, so.UserID)
	d, err := scanSong(s.db.QueryRowContext(ctx, `SELECT `+songCols+` FROM songs
		WHERE status = ? AND id != ? AND (`+strings.Join(conds, " OR ")+`)
		AND (client_stems = 0 OR user_id = ?) ORDER BY updated_at DESC LIMIT 1`, args...))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return d, err
}

// SameAudioAhead diz se outra música com o mesmo áudio (mesmo vídeo ou mesmo sha256) está mais
// adiantada que esta no caminho até as faixas: vale esperar por ela e reaproveitar o resultado em
// vez de baixar ou separar de novo. "Mais adiantada" é:
//   - já baixada e na separação, quando esta ainda vai baixar; ou
//   - com o mesmo tipo de trabalho (kind) rodando agora e criada antes desta — o desempate entre
//     trabalhos simultâneos, para só um deles seguir.
//
// A ordem de criação sozinha não serve: a fila alterna entre usuários, então a música criada
// depois pode muito bem ser a primeira a rodar.
func (s *Store) SameAudioAhead(ctx context.Context, so *Song, kind string) (bool, error) {
	conds, args := []string{}, []any{so.ID}
	if so.Source == "youtube" && so.SourceID != "" {
		conds = append(conds, `(o.source = 'youtube' AND o.source_id = ? AND (o.client_audio = 0 OR o.user_id = ?))`)
		args = append(args, so.SourceID, so.UserID)
	}
	if so.ContentHash != "" {
		conds = append(conds, `o.content_hash = ?`)
		args = append(args, so.ContentHash)
	}
	if len(conds) == 0 {
		return false, nil
	}
	args = append(args, kind, kindDownload, StatusProcessing, so.CreatedAt, so.CreatedAt, so.ID, kind)
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM songs o WHERE o.id != ? AND (`+strings.Join(conds, " OR ")+`) AND (
			(? = ? AND o.status = ?)
			OR ((o.created_at < ? OR (o.created_at = ? AND o.id < ?)) AND EXISTS (
				SELECT 1 FROM jobs j WHERE j.ref = o.id AND j.kind = ? AND j.state = 'running')))`, args...).Scan(&n)
	return n > 0, err
}

// StuckSongs devolve músicas que deveriam estar andando mas não têm trabalho na fila (o servidor
// caiu entre gravar a música e enfileirar, por exemplo) e estão paradas desde antes de `before`.
func (s *Store) StuckSongs(ctx context.Context, before int64, limit int) ([]*Song, error) {
	return s.querySongs(ctx, `SELECT `+songCols+` FROM songs WHERE status IN (?, ?, ?) AND updated_at < ?
		AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.ref = songs.id AND j.kind IN (?, ?))
		ORDER BY updated_at ASC LIMIT ?`,
		StatusUploaded, StatusDownloading, StatusProcessing, before, kindDownload, kindSeparate, limit)
}

// ---------- contagens (saúde / painel) ----------

func (s *Store) Counts(ctx context.Context) (map[string]int, error) {
	out := map[string]int{}
	rows, err := s.db.QueryContext(ctx, `SELECT 'songs_' || status, COUNT(*) FROM songs GROUP BY status
		UNION ALL SELECT 'jobs_' || kind || '_' || state, COUNT(*) FROM jobs GROUP BY kind, state
		UNION ALL SELECT 'users', COUNT(*) FROM users
		UNION ALL SELECT 'renders', COUNT(*) FROM renders`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var k string
		var n int
		if err := rows.Scan(&k, &n); err != nil {
			return nil, err
		}
		out[k] = n
	}
	return out, rows.Err()
}
