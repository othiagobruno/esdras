#!/usr/bin/env bash
# Deploy completo do backend do Esdras na Cloudflare:
#   - R2 (esdras-audio), D1 (esdras-db), Queues (esdras-imports, esdras-downloads)
#   - Worker esdras-api (Go/Wasm) e Worker esdras-ytdl (TypeScript + Container yt-dlp/ffmpeg)
#
# Pré-requisitos: wrangler logado (npx wrangler login), Docker rodando (para construir o Container),
# plano Workers Paid (Containers) e um token do Replicate.
#
# Uso:
#   REPLICATE_API_TOKEN=r8_xxx ./scripts/deploy-cloudflare.sh
# Opcional: YTDLP_COOKIES / YTDLP_PROXY caso o YouTube bloqueie o IP do Container.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
API="$ROOT/api"
YTDL="$ROOT/ytdl"
W="npx --yes wrangler@4"

if [ -z "${REPLICATE_API_TOKEN:-}" ]; then
  echo "⚠️  REPLICATE_API_TOKEN não definido: a separação só funciona depois de rodar"
  echo "    (cd api && npx wrangler secret put REPLICATE_API_TOKEN)"
fi

rand() { openssl rand -hex 32; }

echo "==> R2 bucket"
$W r2 bucket create esdras-audio 2>/dev/null || echo "   (já existe)"

echo "==> Queue"
$W queues create esdras-imports 2>/dev/null || echo "   (já existe)"
$W queues create esdras-downloads 2>/dev/null || echo "   (já existe)"

echo "==> D1"
DB_ID="$($W d1 list --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const db=JSON.parse(s).find(d=>d.name==="esdras-db");if(db)console.log(db.uuid)})')"
if [ -z "$DB_ID" ]; then
  $W d1 create esdras-db >/dev/null
  DB_ID="$($W d1 list --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).find(d=>d.name==="esdras-db").uuid))')"
fi
echo "   database_id=$DB_ID"
sed -i.bak -E "s/\"database_id\": \"[^\"]*\"/\"database_id\": \"$DB_ID\"/" "$API/wrangler.jsonc" && rm -f "$API/wrangler.jsonc.bak"

echo "==> Migrações D1"
(cd "$API" && $W d1 migrations apply esdras-db --remote)

INTERNAL_TOKEN="${INTERNAL_TOKEN:-$(rand)}"

echo "==> Deploy inicial esdras-api (sem o binding do ytdl, que ainda pode não existir)"
(cd "$API" && npm install --silent && node -e '
  const fs=require("fs"); const c=JSON.parse(fs.readFileSync("wrangler.jsonc","utf8"));
  delete c.services; fs.writeFileSync("wrangler.bootstrap.json", JSON.stringify(c,null,2));' \
  && $W deploy -c wrangler.bootstrap.json; rm -f wrangler.bootstrap.json)

echo "==> Secrets esdras-api"
(cd "$API" && {
  printf '%s' "${JWT_SECRET:-$(rand)}" | $W secret put JWT_SECRET
  printf '%s' "${SIGNING_SECRET:-$(rand)}" | $W secret put SIGNING_SECRET
  printf '%s' "$INTERNAL_TOKEN" | $W secret put INTERNAL_TOKEN
  if [ -n "${REPLICATE_API_TOKEN:-}" ]; then printf '%s' "$REPLICATE_API_TOKEN" | $W secret put REPLICATE_API_TOKEN; fi
})

echo "==> Deploy esdras-ytdl (Container yt-dlp + ffmpeg)"
(cd "$YTDL" && npm install --silent && $W deploy)
(cd "$YTDL" && {
  printf '%s' "$INTERNAL_TOKEN" | $W secret put INTERNAL_TOKEN
  [ -n "${YTDLP_COOKIES:-}" ] && printf '%s' "$YTDLP_COOKIES" | $W secret put YTDLP_COOKIES
  [ -n "${YTDLP_PROXY:-}" ] && printf '%s' "$YTDLP_PROXY" | $W secret put YTDLP_PROXY
  true
})

echo "==> Deploy final esdras-api (com o binding do ytdl)"
(cd "$API" && $W deploy)

cat <<EOF

✅ Backend publicado.
Próximos passos:
  1. Pegue a URL do esdras-api (https://esdras-api.<seu-subdominio>.workers.dev) e defina
     "PUBLIC_BASE_URL" em api/wrangler.jsonc; depois rode: (cd api && npx wrangler deploy)
  2. Aponte os apps para ela: EXPO_PUBLIC_API_URL=<url> (app/.env e build do Mac).
EOF
