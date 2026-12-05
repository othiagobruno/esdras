# Esdras

Separe **voz, violão/guitarra, bateria, baixo, teclado** (e "outros") de qualquer música, mude o **tom** e o **andamento**, repita trechos (loop A‑B) e exporte o seu mix. Importe arquivos do aparelho ou **músicas, álbuns e playlists do YouTube / YouTube Music**.

| Pasta | O que é |
|---|---|
| [`app/`](app) | App **Expo** (roda no **Expo Go**; iOS, Android e web) |
| [`desktop/`](desktop) | App para **Mac** com **Electron** (empacota o build web do app Expo) |
| [`api/`](api) | API em **Go** rodando em **Cloudflare Workers** (Wasm) — D1, R2, Queues, cron |
| [`ytdl/`](ytdl) | Serviço de mídia: Worker + **Cloudflare Containers** — `yt-dlp`/`ffmpeg` e o **separador Demucs** |
| [`firebase/`](firebase) | Configuração do Firebase Auth (e-mail e senha) |
| [`scripts/deploy-cloudflare.sh`](scripts/deploy-cloudflare.sh) | Deploy completo do backend |

## Produção

- API: `https://esdras-api.inside-tech.workers.dev` (o `esdras-ytdl` não tem URL pública; só a API o acessa)
- App (Expo Go): projeto `@othiagobruno/esdras-app`, branch `production` no EAS Update
- Mac: página de download em `https://othiagobruno.github.io/esdras/` (pasta [`site/`](site)); instaladores na [última release](https://github.com/othiagobruno/esdras/releases/latest) — veja [Releases do Mac](#releases-do-mac).

## Como funciona

```
App (Expo Go / Mac) ──► esdras-api (Go/Wasm no Workers) ──► D1 (dados) + R2 (áudio)
                              └─► esdras-ytdl (service binding) ──► Queue
                                    ├─► Container separador: Demucs htdemucs_6s em CPU (4 vCPU)
                                    └─► Container de mídia: yt-dlp + ffmpeg
                                          • baixa do YouTube / YouTube Music
                                          • renderiza tom (Rubber Band) e exporta mix
```

- **Sem login obrigatório:** cada aparelho gera um ID secreto (SecureStore) e troca por um token de sessão (`POST /v1/session`).
- **Conta opcional (e-mail e senha):** Firebase Authentication no projeto `esdras-app-4ead`. O app manda e-mail/senha para `POST /v1/auth/login`; o Worker fala com o Identity Toolkit (`FIREBASE_API_KEY`, a chave Web pública) e passa a biblioteca do aparelho para a conta. Qualquer aparelho que entrar na conta vê as mesmas músicas. Provedor ativado com `cd firebase && firebase deploy --only auth`.
- **Separação:** upload → R2 → fila → Container separador com Demucs `htdemucs_6s` (≈1 min para uma música de 3 min) → faixas no R2, com progresso ao vivo. Alternativa: `SEPARATOR=replicate` (+ `REPLICATE_API_TOKEN`) usa o Demucs no Replicate.
- **Tom:** renderizado no servidor (ffmpeg + rubberband, preservando formantes na voz) e guardado em cache por semitom.
- **Andamento:** no aparelho (`expo-audio`, `setPlaybackRate` com correção de tom), de 50% a 150%.
- **Mixer:** 6 players sincronizados (correção de deriva), volume, mudo, solo, predefinições ("Sem voz"...), loop A‑B, exportar MP3, compartilhar faixas.
- **YouTube:** links de vídeo, música, álbum ou playlist (até 50 por vez, 20 min por música).

## Rodando localmente

Pré‑requisitos: Node 20+, Go 1.24+, Python 3.11+ com `yt-dlp`, `ffmpeg` e (opcional) Deno.

```bash
# 1) servidor yt-dlp/ffmpeg local (o mesmo código do Container)
python3 -m venv .venv && .venv/bin/pip install "yt-dlp[default]"
PORT=8090 INTERNAL_TOKEN=dev-internal-token .venv/bin/python ytdl/container/server.py
```

```bash
# 2) API + ytdl (em outro terminal). SEPARATOR:mock copia o original em cada faixa (sem custo do Replicate)
cd api && npm install && cd ../ytdl && npm install && cd ../api
npx wrangler d1 migrations apply esdras-db --local
npx wrangler dev -c wrangler.jsonc -c ../ytdl/wrangler.jsonc --var SEPARATOR:mock --port 8787
```

Para separar de verdade localmente, rode o separador no Docker e aponte o ytdl para ele:

```bash
docker build -t esdras-separator ytdl/separator
docker run --rm -p 8098:8080 -e INTERNAL_TOKEN=dev-internal-token esdras-separator
# ytdl/.dev.vars: DEV_SEPARATOR_URL=http://localhost:8098  — e rode o wrangler dev sem --var SEPARATOR:mock
```

`api/.dev.vars` e `ytdl/.dev.vars` (não versionados):

```
# api/.dev.vars
JWT_SECRET=dev-jwt-secret-change-me
SIGNING_SECRET=dev-signing-secret-change-me
INTERNAL_TOKEN=dev-internal-token
REPLICATE_API_TOKEN=
# ytdl/.dev.vars
INTERNAL_TOKEN=dev-internal-token
DEV_CONTAINER_URL=http://localhost:8090
```

```bash
# 3) app no Expo Go
cd app && npm install
EXPO_PUBLIC_API_URL=http://<IP-do-seu-Mac>:8787 npx expo start
```

```bash
# 4) app do Mac
cd desktop && npm install
EXPO_PUBLIC_API_URL=http://localhost:8787 npm run dev
```

Gerar o `.dmg`: `EXPO_PUBLIC_API_URL=https://esdras-api.<sub>.workers.dev npm run dist:mac` (saída em `desktop/dist/`).

Se o `npm install` do Electron falhar ao extrair o binário (visto com Node 26), use Node 22 LTS.

## Deploy na Cloudflare

Requer plano **Workers Paid** (Containers) e **Docker** rodando para construir as imagens dos Containers.

```bash
./scripts/deploy-cloudflare.sh
```

O script cria R2/D1/Queue, aplica as migrações, gera os segredos (`JWT_SECRET`, `SIGNING_SECRET`, `INTERNAL_TOKEN`) e publica os dois Workers e os dois Containers. Depois:

1. Defina `PUBLIC_BASE_URL` em `api/wrangler.jsonc` com a URL do `esdras-api` e rode `npx wrangler deploy` em `api/` (os Containers baixam o áudio por essa URL).
2. Configure `EXPO_PUBLIC_API_URL` no app (`app/.env`) e no build do Mac.

Se o YouTube bloquear o IP do Container ("Sign in to confirm you're not a bot"), configure `YTDLP_COOKIES` (arquivo de cookies no formato Netscape, em texto ou base64) e/ou `YTDLP_PROXY` no `esdras-ytdl`.

## Releases do Mac

Todo push na `main` roda [`.github/workflows/desktop-release.yml`](.github/workflows/desktop-release.yml):
compila o app para Apple Silicon e Intel, assina, gera `SHA256SUMS.txt` e um atestado de origem (Sigstore),
publica a release `v1.1.<build>` e atualiza a página do GitHub Pages. Os arquivos têm nomes fixos
(`Esdras-arm64.dmg`, `Esdras-x64.dmg`), então `…/releases/latest/download/Esdras-arm64.dmg` é sempre a versão mais nova.

Assinatura (segredos em *Settings → Secrets and variables → Actions*):

| Segredo | O que é |
|---|---|
| `CSC_LINK` | certificado **Developer ID Application** exportado como `.p12`, em base64 |
| `CSC_KEY_PASSWORD` | senha do `.p12` |
| `APPLE_API_KEY` | chave da App Store Connect (`.p8`) em base64 — para notarizar |
| `APPLE_API_KEY_ID` / `APPLE_API_ISSUER` | ID da chave e Issuer ID |

Sem `CSC_LINK` a release sai com assinatura ad-hoc: na primeira vez o macOS bloqueia e é preciso liberar em
Ajustes do Sistema → Privacidade e Segurança → Abrir Mesmo Assim. Com `CSC_LINK` e as
três chaves da Apple, sai assinada e notarizada, e o Mac abre direto. Para mudar a versão base, edite `version` em
`desktop/package.json` (o último número é o número do build).

## Publicar o app (EAS)

```bash
cd app
npx eas-cli@latest init            # vincula o projeto à sua conta Expo
EXPO_PUBLIC_API_URL=https://... npx eas-cli@latest update --branch production --message "Esdras"
```

`eas update` publica para o Expo Go/dev builds. Para as lojas: `npx eas-cli@latest build -p ios|android` e `eas submit`.

## API (resumo)

| Método | Rota | |
|---|---|---|
| POST | `/v1/session` | `{deviceId}` → `{token, user}` |
| POST | `/v1/auth/login` | `{email, password, mode: signin\|signup, deviceId}` → `{token, user}` (leva a biblioteca do aparelho) |
| POST | `/v1/auth/reset` | `{email}` → e-mail de redefinição de senha |
| GET/PATCH/DELETE | `/v1/me` | perfil / apagar todos os dados |
| GET/POST | `/v1/songs` | listar / enviar áudio (corpo bruto + `X-Filename`, `X-Title`, `X-Artist`) |
| GET/PATCH/DELETE | `/v1/songs/{id}` | detalhes (com URLs assinadas das faixas), editar, excluir |
| POST | `/v1/songs/{id}/retry` | tentar de novo |
| POST/GET | `/v1/songs/{id}/pitch[/{n}]` | renderizar/consultar faixas em outro tom (−12..+12) |
| POST/GET | `/v1/songs/{id}/mix[/{param}]` | exportar mix (tom, andamento, volumes) |
| POST | `/v1/youtube/resolve` | `{url}` → música ou playlist |
| POST | `/v1/youtube/import` | `{items}` → cria músicas e enfileira downloads |
| GET | `/v1/files/{key}` | download por URL assinada |
| POST | `/v1/webhooks/replicate` | webhook do Replicate (assinado) |
| POST | `/v1/internal/*` | callbacks do esdras-ytdl (token interno) |

Testes: `cd api && go test ./internal/...` · `cd app && npx tsc --noEmit && npx expo lint` · `cd ytdl && npx tsc --noEmit`.

## Aviso legal

Baixar áudio do YouTube pode violar os Termos de Serviço do YouTube e direitos autorais; isso também pode levar à rejeição na App Store / Google Play. Use apenas conteúdo que você tem direito de usar.
