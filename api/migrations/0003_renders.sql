-- Renderizações no servidor: faixas com tom alterado e mix exportado
CREATE TABLE IF NOT EXISTS renders (
  id         TEXT PRIMARY KEY,           -- <songId>:<kind>:<param>
  song_id    TEXT NOT NULL,
  kind       TEXT NOT NULL,              -- pitch | mix
  param      TEXT NOT NULL,
  status     TEXT NOT NULL,              -- processing | succeeded | failed
  error      TEXT NOT NULL DEFAULT '',
  outputs    TEXT NOT NULL DEFAULT '[]', -- JSON: [{"name":"vocals","key":"..."}]
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_renders_song ON renders(song_id);
