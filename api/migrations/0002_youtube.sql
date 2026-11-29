-- Importação do YouTube / YouTube Music
ALTER TABLE songs ADD COLUMN source TEXT NOT NULL DEFAULT 'upload'; -- upload | youtube
ALTER TABLE songs ADD COLUMN source_id TEXT NOT NULL DEFAULT '';
ALTER TABLE songs ADD COLUMN thumbnail TEXT NOT NULL DEFAULT '';
ALTER TABLE songs ADD COLUMN duration_sec INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_songs_status ON songs(status, updated_at);
