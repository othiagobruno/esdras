-- Esdras API — schema inicial
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS songs (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title          TEXT NOT NULL,
  artist         TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL,             -- uploaded | processing | finalizing | succeeded | failed
  progress       INTEGER NOT NULL DEFAULT 0, -- 0..100
  error          TEXT NOT NULL DEFAULT '',
  original_key   TEXT NOT NULL,
  original_name  TEXT NOT NULL DEFAULT '',
  content_type   TEXT NOT NULL DEFAULT 'audio/mpeg',
  size_bytes     INTEGER NOT NULL DEFAULT 0,
  prediction_id  TEXT NOT NULL DEFAULT '',
  stems          TEXT NOT NULL DEFAULT '[]', -- JSON: ["vocals","drums",...]
  bpm            REAL NOT NULL DEFAULT 0,
  musical_key    TEXT NOT NULL DEFAULT '',
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_songs_user ON songs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_songs_prediction ON songs(prediction_id);
