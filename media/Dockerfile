# Serviço de mídia do Esdras: baixa áudio do YouTube / YouTube Music (yt-dlp) e processa áudio
# (ffmpeg + rubberband: mudança de tom e mixagem).

# Provedor de PO Token (bgutil-ytdlp-pot-provider), compilado do código-fonte.
# O YouTube exige esse token de alguns clientes; sem ele o servidor cai mais vezes na
# "verificação de robô". Se a compilação falhar, a imagem continua funcionando sem ele.
FROM node:24-bookworm-slim AS pot
ARG BGUTIL_VERSION=2.0.2
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /out \
 && ( git clone --depth 1 --single-branch --branch "$BGUTIL_VERSION" \
        https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /src \
      && cd /src/server && npm ci --no-audit --no-fund && npx tsc \
      && cp -r build node_modules package.json /out/ ) \
 || echo "AVISO: provedor de PO Token não compilou; o yt-dlp seguirá sem ele"

FROM python:3.13-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl unzip \
 && rm -rf /var/lib/apt/lists/*

# yt-dlp precisa de um runtime JavaScript (Deno) para resolver os desafios do YouTube.
RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh -s -- -y \
 && deno --version

# Node.js para o servidor de PO Token
COPY --from=node:24-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=pot /out /opt/bgutil

COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY server.py /app/server.py
WORKDIR /app
# O provedor de PO Token (Node) só é ligado enquanto há downloads; a memória dele tem teto.
# YTDLP_AUTO_UPDATE=1: uma vez por dia o serviço procura uma versão nova do yt-dlp (o YouTube muda
# sempre) e se reinicia sozinho quando está ocioso. Ponha 0 para atualizar só a cada deploy.
ENV PORT=8080 PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 MALLOC_ARENA_MAX=2 \
    YTDLP_AUTO_UPDATE=1 \
    POT_PROVIDER_URL=http://127.0.0.1:4416 \
    POT_PROVIDER_CWD=/opt/bgutil \
    POT_PROVIDER_CMD="test -f /opt/bgutil/build/main.js && exec node --max-old-space-size=256 /opt/bgutil/build/main.js"
EXPOSE 8080
CMD ["python", "server.py"]
