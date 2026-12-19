# Esdras

Separe **voz, violão/guitarra, bateria, baixo, teclado** (e "outros") de qualquer música, mude o **tom** e o **andamento**, repita trechos (loop A‑B) e exporte o seu mix. Importe arquivos do aparelho ou **músicas, álbuns e playlists do YouTube / YouTube Music**.

| Pasta | O que é |
|---|---|
| [`app/`](app) | App **Expo** (roda no **Expo Go**; iOS, Android e web) |
| [`desktop/`](desktop) | App para **Mac** com **Electron** (empacota o build web do app Expo) |
| [`api/`](api) | API em **Go** (um binário, SQLite embutido): dados, arquivos e a fila de trabalhos |
| [`media/`](media) | Serviço de mídia: `yt-dlp` (YouTube) e `ffmpeg` + Rubber Band (tom e mix) |
| [`separator/`](separator) | Separador de faixas: **Demucs** `htdemucs_6s` em CPU |
| [`firebase/`](firebase) | Configuração do Firebase Auth (e-mail e senha) |

## Produção

O backend roda inteiro no **qhost** (projeto `esdras`, três serviços construídos a partir deste repositório).

- API: `https://api-o45p.qhost.dev` — a única com endereço público. `media` e `separator` só existem na rede privada do projeto.
- App (Expo Go): projeto `@othiagobruno/esdras-app`, branch `production` no EAS Update
- Mac: página de download em `https://othiagobruno.github.io/esdras/` (pasta [`site/`](site)); instaladores na [última release](https://github.com/othiagobruno/esdras/releases/latest) — veja [Releases do Mac](#releases-do-mac).

## Como funciona

```
App (Expo Go / Mac) ──► api (Go)  ── volume /data: SQLite + áudio + segredos
                          │  fila própria (download → separação → renderização)
                          ├─► media      yt-dlp + ffmpeg: baixa do YouTube, muda o tom, exporta o mix
                          └─► separator  Demucs htdemucs_6s: voz, violão, bateria, baixo, teclado, outros
```

- **Sem login obrigatório:** cada aparelho gera um ID secreto (SecureStore) e troca por um token de sessão (`POST /v1/session`).
- **Conta opcional (e-mail e senha):** Firebase Authentication no projeto `esdras-app-4ead` — a única dependência fora do qhost. O app manda e-mail/senha para `POST /v1/auth/login`; a API fala com o Identity Toolkit (`FIREBASE_API_KEY`, a chave Web pública) e passa a biblioteca do aparelho para a conta. Provedor ativado com `cd firebase && firebase deploy --only auth`.
- **Separação:** upload → disco → fila → separador → seis faixas em MP3 (256 kbps), com progresso ao vivo, tom e andamento estimados.
- **Separação no Mac:** com o app do Mac aberto, quem separa é a GPU dele, em segundos; o servidor fica de reserva — veja [Separação no Mac](#separação-no-mac).
- **Sem trabalho repetido:** a mesma música (mesmo vídeo do YouTube ou mesmo arquivo, pelo sha256) é baixada e separada uma vez só; quem a importar depois recebe as faixas prontas na hora.
- **Fila justa:** uma música por vez em cada etapa, alternando entre os usuários (uma playlist de 50 músicas não trava quem enviou uma só). Se o YouTube limitar o servidor, os downloads fazem uma pausa e voltam sozinhos.
- **Tom:** renderizado no servidor (ffmpeg + rubberband, preservando formantes na voz) e guardado em cache por semitom.
- **Andamento:** no aparelho (`expo-audio`, `setPlaybackRate` com correção de tom), de 50% a 150%.
- **Mixer:** 6 players sincronizados (correção de deriva), volume, mudo, solo, predefinições ("Sem voz"...), loop A‑B, exportar MP3, compartilhar faixas.
- **YouTube:** links de vídeo, música, álbum ou playlist (20 min por música). O app do Mac baixa pela conexão da pessoa, inclusive o que foi importado no celular com a mesma conta.
- **Playlists:** cada playlist importada aparece na biblioteca com o nome e a ordem originais; a mesma música pode estar em várias.

### Consumo do servidor

Os três serviços foram feitos para dividir uma máquina pequena com outros projetos:

| Serviço | Parado | Trabalhando | Limite no qhost |
|---|---|---|---|
| `api` | ~5 MB | ~25 MB; uploads e downloads passam direto para o disco | 0,25 vCPU · 256 MB |
| `media` | ~100 MB | um download e um `ffmpeg` por vez (uma thread cada); o provedor de PO Token (Node) só fica ligado enquanto há downloads | 0,5 vCPU · 768 MB |
| `separator` | ~30 MB (o modelo sai da memória depois de 2 min sem fila) | ~1,8 GB fixos, seja a música de 3 ou de 20 minutos; threads = limite de CPU do contêiner | 1 vCPU · 3 GB |

Os limites somam 1,75 vCPU no pior caso (separação, mudança de tom e API ocupadas ao mesmo tempo) — a máquina atual tem 2 vCPU e 8 GB, divididos com outros projetos. Parado, o backend inteiro usa ~140 MB e nenhuma CPU.

O separador não usa o `python -m demucs` (que carrega a música e as seis faixas inteiras na memória: 4,8 GB numa música de 8 minutos). O [`engine.py`](separator/engine.py) aplica o mesmo modelo, com os mesmos blocos e pesos — o resultado é idêntico —, lendo o áudio do disco e gravando os MP3 aos poucos.

A velocidade depende só da CPU que cada serviço pode usar (medido em produção, dezembro de 2026):

- **Separação** com 1 vCPU: metade do tempo real — uma música de 4 minutos leva ~8 minutos. Com 2 vCPU, ~4 minutos (as threads acompanham o `cpuLimit` do `separator` sozinhas).
- **Mudança de tom** com 0,5 vCPU: ~1,2 s por faixa para cada 6 s de música — as seis faixas de uma música de 4 minutos levam ~5 minutos (a metade com 1 vCPU no `media`). Cada tom é feito uma vez e fica em cache.

`GET /v1/internal/stats` (com `X-Internal-Token`) mostra as filas, o disco usado, a carga da máquina e os limites do contêiner.

## Rodando localmente

Pré‑requisitos: Node 20+, Go 1.25+, Python 3.12 e `ffmpeg` (com `ffprobe`); Deno é recomendado para o `yt-dlp`.

```bash
# 1) serviço de mídia
python3 -m venv .venv && .venv/bin/pip install -r media/requirements.txt
PORT=8090 INTERNAL_TOKEN=dev-internal-token .venv/bin/python media/server.py
```

```bash
# 2) API (em outro terminal). SEPARATOR=mock copia o original em cada faixa, sem rodar o Demucs
cd api
PORT=8787 DATA_DIR=./data INTERNAL_TOKEN=dev-internal-token SEPARATOR=mock \
  MEDIA_URL=http://localhost:8090 INTERNAL_BASE_URL=http://localhost:8787 go run .
```

Para separar de verdade, rode também o separador e troque `SEPARATOR=mock` por `SEPARATOR_URL=http://localhost:8098`:

```bash
python3.12 -m venv .sepenv
.sepenv/bin/pip install --index-url https://download.pytorch.org/whl/cpu torch==2.5.1 torchaudio==2.5.1
.sepenv/bin/pip install demucs==4.0.1 lameenc==1.8.1 "numpy<2"
PORT=8098 INTERNAL_TOKEN=dev-internal-token .sepenv/bin/python separator/separator.py
```

Os segredos da API (`JWT_SECRET`, `SIGNING_SECRET`) são gerados na primeira partida e ficam em `DATA_DIR/secrets.json`; definir as variáveis de ambiente tem prioridade.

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

Gerar o `.dmg`: `EXPO_PUBLIC_API_URL=https://api-o45p.qhost.dev npm run dist:mac` (saída em `desktop/dist/`).

Se o `npm install` do Electron falhar ao extrair o binário (visto com Node 26), use Node 22 LTS.

## Deploy no qhost

Projeto `esdras`, três serviços do tipo GitHub apontando para este repositório, cada um com o seu `Dockerfile`:

| Serviço | Pasta (`rootDir`) | Porta | Extras |
|---|---|---|---|
| `api` | `api` | 8080 | volume em `/data`, domínio público, healthcheck `/health`, **1 réplica** (SQLite e arquivos locais) |
| `media` | `media` | 8080 | só rede privada |
| `separator` | `separator` | 8080 | só rede privada |

Cada serviço só é reconstruído quando a sua pasta muda (`watchPatterns`). Variáveis:

| Onde | Variável | Valor |
|---|---|---|
| compartilhada | `INTERNAL_TOKEN` | segredo aleatório; os três serviços usam `${{shared.INTERNAL_TOKEN}}` |
| `api` | `MEDIA_URL` / `SEPARATOR_URL` | `http://media.qhost.internal:8080` / `http://separator.qhost.internal:8080` |
| `api` | `INTERNAL_BASE_URL` | `http://api.qhost.internal:8080` (por onde `media` e `separator` buscam os áudios) |
| `api` | `PUBLIC_BASE_URL` | o endereço público da API |
| `api` | `FIREBASE_API_KEY` | chave Web do projeto Firebase |
| `api` | `DATA_DIR` | `/data` |

Ajustes opcionais — `api`: `MAX_UPLOAD_MB` (60), `MAX_DURATION_SEC` (1200), `DOWNLOAD_CONCURRENCY`/`SEPARATE_CONCURRENCY`/`RENDER_CONCURRENCY` (1), `RENDER_TTL_DAYS` (30). `separator`: `SEP_THREADS`, `IDLE_EXIT_SEC` (120), `MP3_BITRATE` (256). `media`: `MAX_PARALLEL_FFMPEG`, `DOWNLOAD_GAP_SEC` (4), `POT_IDLE_SEC` (300), `YTDLP_AUTO_UPDATE` (1: procura uma versão nova do `yt-dlp` uma vez por dia e se reinicia quando está ocioso).

### YouTube e o IP do servidor

O YouTube recusa downloads de IPs de datacenter que ele marcou ("Sign in to confirm you're not a bot"). Quando isso acontece, **nenhum** cliente do `yt-dlp` passa (testados 12, com PO Token) e o servidor sozinho não consegue baixar.

Por isso o **app do Mac** baixa por conta própria ([`desktop/ytdl.js`](desktop/ytdl.js)): ele busca o `yt-dlp` oficial na release do GitHub, confere o SHA-256, guarda na pasta de dados do app e verifica atualizações uma vez por dia. O áudio vai para `POST /v1/songs/{id}/audio` e segue para a separação. O Mac precisa estar aberto e na mesma conta do celular. Áudio entregue assim não é reaproveitado para outras pessoas só pelo id do vídeo, porque o servidor não tem como conferir a origem.

Para o servidor também conseguir baixar, há três saídas, todas no serviço `media`:

- `YTDLP_COOKIES`: cookies de uma conta do YouTube (arquivo no formato Netscape, em texto ou base64). Use uma conta só para isso — o YouTube pode restringi-la. Depois que os cookies resolvem uma vez, os pedidos seguintes já saem com eles por 6 horas.
- `YTDLP_PROXY`: um proxy de saída (`http://usuario:senha@host:porta`), de preferência residencial.
- IPv6: se a máquina tiver IPv6 e a rede dos contêineres o repassar, o `yt-dlp` passa a sair por ele, que raramente está marcado.

`GET /health` do `media` informa `cookies` e `cookies_first`; o log de partida mostra se há cookies e proxy configurados.

Backup: tudo o que importa está no volume `/data` do `api` (`esdras.db`, `files/`, `secrets.json`).

## Separação no Mac

O app do Mac roda o mesmo modelo do servidor na GPU (WebGPU, pelo ONNX Runtime Web). Num M5 Max, uma música de 6min24 fica pronta em ~20 s mais o tempo de envio; o som é o mesmo do servidor (diferença abaixo de −70 dB antes do MP3).

- O app pega as músicas da conta que esperam separação, inclusive as enviadas pelo celular, uma por vez, mesmo que o servidor já tenha começado. Enquanto o Mac trabalha, o servidor não começa as outras da mesma conta.
- A posse tem prazo de 75 s, renovado pelo app. Se o Mac fechar, o prazo vence e o servidor separa.
- Sem GPU compatível, com menos de 2× o tempo real ou em músicas acima de 20 minutos, o app devolve a música e o servidor separa.
- Faixas feitas num Mac só são reaproveitadas para o próprio dono, porque o servidor não tem como conferi-las.

O motor fica em [`desktop/separator/`](desktop/separator) (`worker.mjs`: modelo e blocos; `stem-worker.mjs`: uma faixa, do espectrograma ao MP3; `dsp.mjs`: STFT, tom e andamento) e precisa dar o mesmo resultado de [`engine.py`](separator/engine.py): mudou um, mude o outro. O modelo (60 MB) não fica no git; o workflow da release o gera e guarda no cache. Para gerar aqui:

```bash
python3.12 -m venv .modelenv && .modelenv/bin/pip install -r desktop/scripts/model-requirements.txt
```

```bash
.modelenv/bin/python desktop/scripts/export-model.py
```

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
npm install                        # o eas-cli lê o app.json com os plugins instalados
npx eas-cli@latest init            # só na primeira vez: vincula o projeto à sua conta Expo
npx eas-cli@latest update --branch production --environment production --message "Esdras"
```

Desde o SDK 55 o `eas update` exige `--environment` e usa só as variáveis guardadas nesse ambiente do EAS: o
`app/.env` local não entra no pacote. O ambiente `production` deste projeto não define `EXPO_PUBLIC_API_URL`,
então o app publicado usa `extra.apiUrl` de [`app/app.json`](app/app.json). Para apontar para outra API, mude esse
campo ou grave a variável no EAS, que tem prioridade:

```bash
npx eas-cli@latest env:set production --name EXPO_PUBLIC_API_URL --value https://... --visibility plaintext
```

Para ver o que está publicado: `npx eas-cli@latest update:list --branch production`.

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
| POST | `/v1/youtube/import` | `{items, playlist?: {id, title}}` → cria músicas (dentro da playlist) e enfileira downloads |
| POST | `/v1/songs/{id}/audio` | áudio de um vídeo baixado pelo app do Mac (bytes; `X-Filename` dá a extensão) |
| POST | `/v1/songs/{id}/audio-failed` | `{message}` → o Mac também não conseguiu baixar |
| POST | `/v1/songs/{id}/separation` | o app do Mac pega a música para separar → `{lease, ttlSec, song}` (`409` se outro Mac está com ela) |
| POST | `/v1/songs/{id}/separation/{lease}/renew` | `{progress}` → renova o prazo |
| POST | `/v1/songs/{id}/separation/{lease}/stems/{stem}` | MP3 de uma faixa (bytes) |
| POST | `/v1/songs/{id}/separation/{lease}/finish` | `{bpm, key, durationSec}` → conclui, com as seis faixas já enviadas |
| POST | `/v1/songs/{id}/separation/{lease}/release` | `{unsupported}` → devolve: o servidor separa |
| POST | `/v1/songs/retry-failed` | tentar de novo todas as que falharam |
| GET | `/v1/files/{key}` | download por URL assinada (aceita `Range`) |
| GET | `/v1/internal/stats` | filas, disco e carga do servidor (`X-Internal-Token`) |

Testes: `cd api && go test ./...` · `cd app && npx tsc --noEmit && npx expo lint`.

## Aviso legal

Baixar áudio do YouTube pode violar os Termos de Serviço do YouTube e direitos autorais; isso também pode levar à rejeição na App Store / Google Play. Use apenas conteúdo que você tem direito de usar.
