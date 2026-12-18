-- Playlists do YouTube importadas: uma música pode estar em várias, cada uma com a sua ordem.
CREATE TABLE IF NOT EXISTS playlists (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id  TEXT NOT NULL,              -- id da playlist no YouTube
  title      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, source_id)
);

CREATE TABLE IF NOT EXISTS playlist_songs (
  playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  song_id     TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  pos         INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, song_id)
);
CREATE INDEX IF NOT EXISTS idx_playlist_songs_song ON playlist_songs(song_id);

-- 1 = o áudio de um vídeo veio do app do usuário, não do nosso download. O servidor não tem como
-- confirmar que é mesmo aquele vídeo, então ele só é reaproveitado para o próprio dono.
ALTER TABLE songs ADD COLUMN client_audio INTEGER NOT NULL DEFAULT 0;
