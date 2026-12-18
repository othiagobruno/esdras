-- Esdras API — schema (SQLite, arquivo em DATA_DIR/esdras.db)
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,      -- identificador interno: "device:<hash>" ou "account:<uid>"
  password_hash TEXT NOT NULL DEFAULT '',
  firebase_uid  TEXT,
  account_email TEXT NOT NULL DEFAULT '',  -- e-mail da conta; vazio = aparelho sem conta
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS users_firebase_uid ON users(firebase_uid) WHERE firebase_uid IS NOT NULL;

-- aparelhos que entraram numa conta (o hash do ID do aparelho aponta para o usuário da conta)
CREATE TABLE IF NOT EXISTS device_links (
  handle     TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS songs (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title          TEXT NOT NULL,
  artist         TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL,              -- uploaded | downloading | processing | succeeded | failed
  progress       INTEGER NOT NULL DEFAULT 0, -- 0..100
  error          TEXT NOT NULL DEFAULT '',
  detail         TEXT NOT NULL DEFAULT '',   -- explicação curta da etapa atual (nova tentativa do download...)
  original_key   TEXT NOT NULL DEFAULT '',
  original_name  TEXT NOT NULL DEFAULT '',
  content_type   TEXT NOT NULL DEFAULT 'audio/mpeg',
  size_bytes     INTEGER NOT NULL DEFAULT 0,
  content_hash   TEXT NOT NULL DEFAULT '',   -- sha256 do áudio original (reaproveita faixas já separadas)
  stems          TEXT NOT NULL DEFAULT '[]', -- JSON: ["vocals","drums",...]
  bpm            REAL NOT NULL DEFAULT 0,
  musical_key    TEXT NOT NULL DEFAULT '',
  source         TEXT NOT NULL DEFAULT 'upload', -- upload | youtube
  source_id      TEXT NOT NULL DEFAULT '',
  thumbnail      TEXT NOT NULL DEFAULT '',
  duration_sec   INTEGER NOT NULL DEFAULT 0,
  restarts       INTEGER NOT NULL DEFAULT 0, -- vezes que o vigia recolocou a música na fila
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_songs_user ON songs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_songs_status ON songs(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_songs_source ON songs(source_id) WHERE source_id != '';
CREATE INDEX IF NOT EXISTS idx_songs_hash ON songs(content_hash) WHERE content_hash != '';

-- Renderizações: faixas com tom alterado e mix exportado (são cache: somem se ninguém usa)
CREATE TABLE IF NOT EXISTS renders (
  id         TEXT PRIMARY KEY,           -- <songId>:<kind>:<param>
  song_id    TEXT NOT NULL,
  kind       TEXT NOT NULL,              -- pitch | mix
  param      TEXT NOT NULL,
  status     TEXT NOT NULL,              -- processing | succeeded | failed
  error      TEXT NOT NULL DEFAULT '',
  outputs    TEXT NOT NULL DEFAULT '[]', -- JSON: [{"name":"vocals","key":"..."}]
  used_at    INTEGER NOT NULL DEFAULT 0, -- último uso (para limpar o cache)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_renders_song ON renders(song_id);
CREATE INDEX IF NOT EXISTS idx_renders_used ON renders(used_at);

-- Fila de trabalhos (download, separação, renderização). Sobrevive a reinícios do servidor.
CREATE TABLE IF NOT EXISTS jobs (
  id         TEXT PRIMARY KEY,           -- "<kind>:<ref>"
  kind       TEXT NOT NULL,              -- download | separate | render
  ref        TEXT NOT NULL,              -- id da música ou da renderização
  owner      TEXT NOT NULL DEFAULT '',   -- usuário dono (a fila reveza entre os donos)
  payload    TEXT NOT NULL DEFAULT '{}',
  state      TEXT NOT NULL,              -- queued | running
  attempts   INTEGER NOT NULL DEFAULT 0,
  run_at     INTEGER NOT NULL,           -- ms: só roda a partir daqui (espera entre tentativas)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_ready ON jobs(kind, state, run_at);
CREATE INDEX IF NOT EXISTS idx_jobs_ref ON jobs(ref);

-- Rodízio da fila: a última vez em que cada dono teve um trabalho atendido, por tipo.
CREATE TABLE IF NOT EXISTS queue_turns (
  kind      TEXT NOT NULL,
  owner     TEXT NOT NULL,
  served_at INTEGER NOT NULL,
  PRIMARY KEY (kind, owner)
);
