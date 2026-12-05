package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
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
	ID           string
	UserID       string
	Title        string
	Artist       string
	Status       string
	Progress     int64
	Error        string
	OriginalKey  string
	OriginalName string
	ContentType  string
	SizeBytes    int64
	PredictionID string
	Stems        []string
	BPM          float64
	MusicalKey   string
	Source       string
	SourceID     string
	Thumbnail    string
	DurationSec  int64
	CreatedAt    int64
	UpdatedAt    int64
	// Detail explica a etapa atual (fila, nova tentativa...). Vazio quando não há o que dizer.
	Detail string
	// Restarts conta quantas vezes o cron reiniciou a separação por falta de notícias.
	Restarts int64
}

const (
	StatusUploaded    = "uploaded"
	StatusDownloading = "downloading"
	StatusProcessing  = "processing"
	StatusFinalizing  = "finalizing"
	StatusSucceeded   = "succeeded"
	StatusFailed      = "failed"
)

type Store struct{ db *sql.DB }

// ---------- users ----------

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
	return s.scanUser(s.db.QueryRowContext(ctx,
		`SELECT id, name, email, password_hash, created_at, COALESCE(firebase_uid, ''), account_email FROM users WHERE email = ?`, email))
}

func (s *Store) UserByID(ctx context.Context, id string) (*User, error) {
	return s.scanUser(s.db.QueryRowContext(ctx,
		`SELECT id, name, email, password_hash, created_at, COALESCE(firebase_uid, ''), account_email FROM users WHERE id = ?`, id))
}

func (s *Store) UpdateUser(ctx context.Context, u *User) error {
	_, err := s.db.ExecContext(ctx,
		`UPDATE users SET name = ?, password_hash = ?, updated_at = ? WHERE id = ?`,
		u.Name, u.PasswordHash, nowMs(), u.ID)
	return err
}

func (s *Store) UserByFirebaseUID(ctx context.Context, uid string) (*User, error) {
	return s.scanUser(s.db.QueryRowContext(ctx,
		`SELECT id, name, email, password_hash, created_at, COALESCE(firebase_uid, ''), account_email FROM users WHERE firebase_uid = ?`, uid))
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
	_, err := s.db.ExecContext(ctx, `UPDATE songs SET user_id = ?, updated_at = ? WHERE user_id = ?`, to, nowMs(), from)
	return err
}

func (s *Store) DeleteUser(ctx context.Context, id string) error {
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

const songCols = `id, user_id, title, artist, status, progress, error, original_key, original_name,
	content_type, size_bytes, prediction_id, stems, bpm, musical_key, source, source_id, thumbnail,
	duration_sec, created_at, updated_at, detail, restarts`

type scanner interface{ Scan(dest ...any) error }

func scanSong(sc scanner) (*Song, error) {
	var s Song
	var stems string
	if err := sc.Scan(&s.ID, &s.UserID, &s.Title, &s.Artist, &s.Status, &s.Progress, &s.Error,
		&s.OriginalKey, &s.OriginalName, &s.ContentType, &s.SizeBytes, &s.PredictionID, &stems,
		&s.BPM, &s.MusicalKey, &s.Source, &s.SourceID, &s.Thumbnail, &s.DurationSec, &s.CreatedAt, &s.UpdatedAt, &s.Detail, &s.Restarts); err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(stems), &s.Stems)
	if s.Stems == nil {
		s.Stems = []string{}
	}
	return &s, nil
}

func (s *Store) CreateSong(ctx context.Context, so *Song) error {
	stems, _ := json.Marshal(so.Stems)
	_, err := s.db.ExecContext(ctx, `INSERT INTO songs (`+songCols+`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		so.ID, so.UserID, so.Title, so.Artist, so.Status, so.Progress, so.Error, so.OriginalKey, so.OriginalName,
		so.ContentType, so.SizeBytes, so.PredictionID, string(stems), so.BPM, so.MusicalKey, so.Source, so.SourceID,
		so.Thumbnail, so.DurationSec, so.CreatedAt, so.UpdatedAt, so.Detail, so.Restarts)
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
	rows, err := s.db.QueryContext(ctx, `SELECT `+songCols+` FROM songs WHERE user_id = ? ORDER BY created_at DESC LIMIT 500`, userID)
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

func (s *Store) SaveSong(ctx context.Context, so *Song) error {
	stems, _ := json.Marshal(so.Stems)
	so.UpdatedAt = nowMs()
	_, err := s.db.ExecContext(ctx, `UPDATE songs SET title = ?, artist = ?, status = ?, progress = ?, error = ?,
		prediction_id = ?, stems = ?, bpm = ?, musical_key = ?, original_key = ?, original_name = ?, content_type = ?,
		size_bytes = ?, updated_at = ?, detail = ?, restarts = ? WHERE id = ?`,
		so.Title, so.Artist, so.Status, so.Progress, so.Error, so.PredictionID, string(stems),
		so.BPM, so.MusicalKey, so.OriginalKey, so.OriginalName, so.ContentType, so.SizeBytes, so.UpdatedAt,
		so.Detail, so.Restarts, so.ID)
	return err
}

// ClaimFinalize atomically moves a song into "finalizing" so only one request copies the stems.
// A stale claim (older than 3 minutes) can be taken over.
func (s *Store) ClaimFinalize(ctx context.Context, id string) (bool, error) {
	now := nowMs()
	res, err := s.db.ExecContext(ctx, `UPDATE songs SET status = ?, updated_at = ?
		WHERE id = ? AND (status = ? OR (status = ? AND updated_at < ?))`,
		StatusFinalizing, now, id, StatusProcessing, StatusFinalizing, now-3*60*1000)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n == 1, err
}

func (s *Store) DeleteSong(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM songs WHERE id = ?`, id)
	return err
}

// PendingSongs returns songs still being downloaded or separated (used by the cron job).
func (s *Store) PendingSongs(ctx context.Context, limit int) ([]*Song, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+songCols+` FROM songs WHERE status IN (?, ?, ?)
		ORDER BY updated_at ASC LIMIT ?`, StatusDownloading, StatusProcessing, StatusFinalizing, limit)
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
