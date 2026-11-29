-- Contas com e-mail e senha (Firebase Auth). A biblioteca do aparelho passa a ser da conta.
ALTER TABLE users ADD COLUMN firebase_uid TEXT;
ALTER TABLE users ADD COLUMN account_email TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS users_firebase_uid ON users(firebase_uid) WHERE firebase_uid IS NOT NULL;

-- aparelhos que entraram numa conta (o hash do ID do aparelho aponta para o usuário da conta)
CREATE TABLE IF NOT EXISTS device_links (
  handle     TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
