-- 1 = as faixas foram separadas no app do Mac do usuário, não no nosso separador. O servidor não tem
-- como confirmar o conteúdo, então elas só são reaproveitadas para o próprio dono.
ALTER TABLE songs ADD COLUMN client_stems INTEGER NOT NULL DEFAULT 0;
