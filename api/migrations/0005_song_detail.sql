-- Explicação curta do que está acontecendo com a música (ex.: "Na fila do separador: 3 na frente",
-- "O YouTube pediu uma pausa, tentando de novo"). Some quando a música fica pronta ou falha.
ALTER TABLE songs ADD COLUMN detail TEXT NOT NULL DEFAULT '';
-- Quantas vezes o vigia do servidor (cron) reiniciou a separação por falta de notícias.
ALTER TABLE songs ADD COLUMN restarts INTEGER NOT NULL DEFAULT 0;
