"""Esdras media — servidor HTTP que baixa áudio do YouTube / YouTube Music (yt-dlp) e processa
áudio (ffmpeg + rubberband: mudança de tom e mixagem).

Rotas (todas, menos /health, exigem o header X-Internal-Token quando INTERNAL_TOKEN está definido):
  GET  /health
  POST /resolve   {"url": "..."}          -> metadados da música ou da playlist
  POST /download  {"id": "<videoId>"}     -> bytes do áudio (Content-Length conhecido)
  POST /process   {"op": "pitch", "url", "semitones", "formant"}
                  {"op": "mix", "inputs": [{"url","volume"}], "semitones", "tempo"}
                  -> MP3 processado

Erros: {"error": "<mensagem>", "retryable": bool, "reason": "..."}.
  - 422 = definitivo (vídeo privado, removido, longo demais...): não adianta repetir.
  - 503 = temporário (o YouTube limitou o servidor, pediu verificação de robô, rede...):
          a API repete mais tarde.

Para não pesar no servidor:
  - tudo passa pelo disco em fluxo (nenhum áudio inteiro na memória);
  - um download do YouTube por vez, com intervalo entre eles (rajadas são bloqueadas);
  - no máximo MAX_PARALLEL_FFMPEG processamentos ao mesmo tempo, cada um numa thread;
  - o provedor de PO Token (um processo Node) só fica de pé enquanto há downloads: depois de
    POT_IDLE_SEC parado ele é encerrado e devolve a memória.
"""

import base64
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlencode, urlparse

import yt_dlp

PORT = int(os.environ.get("PORT", "8080"))
INTERNAL_TOKEN = os.environ.get("INTERNAL_TOKEN", "")
WORK = os.environ.get("WORK_DIR", "/tmp/esdras-media")
MAX_DURATION = int(os.environ.get("MAX_DURATION_SEC", str(20 * 60)))
MAX_PLAYLIST = int(os.environ.get("MAX_PLAYLIST_ITEMS", "200"))
MAX_DOWNLOAD_BYTES = int(os.environ.get("MAX_DOWNLOAD_MB", "200")) << 20
# O YouTube limita rajadas de downloads por IP ("This video is not available" / "content isn't
# available, try again later"). O serviço baixa no máximo MAX_PARALLEL_DOWNLOADS por vez e
# espera DOWNLOAD_GAP_SEC entre o início de um download e o próximo.
MAX_PARALLEL_DOWNLOADS = max(1, int(os.environ.get("MAX_PARALLEL_DOWNLOADS", "1")))
DOWNLOAD_GAP_SEC = float(os.environ.get("DOWNLOAD_GAP_SEC", "4"))
# Clientes do YouTube tentados em sequência quando o anterior falha de forma temporária.
# "default" = escolha do yt-dlp; "mweb" funciona bem com PO Token (provedor bgutil).
CLIENT_FALLBACKS = [c.strip() for c in re.split(r"[;,]", os.environ.get("YTDLP_CLIENT_FALLBACKS", "default;mweb")) if c.strip()]
# Quando o YouTube pede "verificação de robô" ao IP do servidor e há cookies (YTDLP_COOKIES), os
# pedidos seguintes já saem com cookies por este tempo, sem repetir as tentativas que falham.
COOKIES_FIRST_SEC = int(os.environ.get("YTDLP_COOKIES_FIRST_SEC", str(6 * 3600)))
POT_PROVIDER_URL = os.environ.get("POT_PROVIDER_URL", "http://127.0.0.1:4416").strip()
POT_PROVIDER_CMD = os.environ.get("POT_PROVIDER_CMD", "").strip()
POT_IDLE_SEC = int(os.environ.get("POT_IDLE_SEC", "300"))
# O YouTube muda sempre e o yt-dlp precisa acompanhar: uma vez por dia o serviço procura uma
# versão nova e, se houver, instala e se reinicia sozinho quando estiver ocioso.
AUTO_UPDATE = os.environ.get("YTDLP_AUTO_UPDATE", "0") == "1"
UPDATE_EVERY_SEC = int(os.environ.get("YTDLP_UPDATE_EVERY_SEC", str(24 * 3600)))
ALLOWED_HOSTS = {
    "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be",
}
VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
EXT_TYPES = {"m4a": "audio/mp4", "webm": "audio/webm", "opus": "audio/ogg", "mp3": "audio/mpeg", "ogg": "audio/ogg"}


def log(msg):
    print(f"[media] {msg}", flush=True)


def cpu_limit():
    """Núcleos que o contêiner pode usar (limite do cgroup, ou os núcleos da máquina)."""
    try:
        quota, period = open("/sys/fs/cgroup/cpu.max").read().split()
        if quota != "max":
            return max(1, int(float(quota) / float(period)))
    except (OSError, ValueError):
        pass
    try:
        quota = int(open("/sys/fs/cgroup/cpu/cpu.cfs_quota_us").read())
        period = int(open("/sys/fs/cgroup/cpu/cpu.cfs_period_us").read())
        if quota > 0 and period > 0:
            return max(1, quota // period)
    except (OSError, ValueError):
        pass
    return os.cpu_count() or 1


MAX_PARALLEL_FFMPEG = max(1, int(os.environ.get("MAX_PARALLEL_FFMPEG") or min(2, cpu_limit())))

# ---------- atividade (para saber quando o serviço está ocioso) ----------

_state = threading.Lock()
_active = 0  # requisições em andamento
_youtube_active = 0  # delas, quantas falam com o YouTube


@contextmanager
def busy(youtube=False):
    global _active, _youtube_active
    with _state:
        _active += 1
        if youtube:
            _youtube_active += 1
    try:
        yield
    finally:
        with _state:
            _active -= 1
            if youtube:
                _youtube_active -= 1
        if youtube:
            pot.touch()


# ---------- provedor de PO Token (bgutil), ligado só quando há trabalho ----------


class PotProvider:
    """O YouTube exige um "PO Token" de alguns clientes; quem gera é um servidor Node (bgutil).
    Ele sobe no primeiro pedido ao YouTube e é encerrado depois de POT_IDLE_SEC sem uso."""

    def __init__(self):
        self.proc = None
        self.lock = threading.Lock()
        self.last_use = 0.0
        self.retry_after = 0.0

    def enabled(self):
        return bool(POT_PROVIDER_CMD and POT_PROVIDER_URL)

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def touch(self):
        self.last_use = time.monotonic()

    def ping(self):
        try:
            with urllib.request.urlopen(POT_PROVIDER_URL.rstrip("/") + "/ping", timeout=2) as r:
                return r.status == 200
        except Exception:  # noqa: BLE001
            return False

    def ensure(self):
        """Garante o provedor de pé. Devolve False se ele não existir ou não subir (o yt-dlp
        segue sem token)."""
        if not self.enabled():
            return False
        with self.lock:
            self.touch()
            if self.alive():
                return True
            if time.monotonic() < self.retry_after:
                return False
            try:
                self.proc = subprocess.Popen(
                    POT_PROVIDER_CMD, shell=True, cwd=os.environ.get("POT_PROVIDER_CWD") or None,
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            except Exception as e:  # noqa: BLE001
                log(f"provedor de PO Token indisponível: {e!r}")
                self.retry_after = time.monotonic() + 600
                return False
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline and self.proc.poll() is None:
                if self.ping():
                    log(f"provedor de PO Token ligado (pid {self.proc.pid})")
                    return True
                time.sleep(0.25)
            log("provedor de PO Token não respondeu; seguindo sem ele por 10 minutos")
            self._kill()
            self.retry_after = time.monotonic() + 600
            return False

    def _kill(self):
        proc, self.proc = self.proc, None
        if proc is None or proc.poll() is not None:
            return
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()
            proc.wait()

    def stop(self):
        with self.lock:
            self._kill()

    def reap(self):
        """Encerra o provedor se ninguém usa o YouTube há POT_IDLE_SEC."""
        with _state:
            if _youtube_active:
                return
        with self.lock:
            if self.alive() and time.monotonic() - self.last_use > POT_IDLE_SEC:
                self._kill()
                log("provedor de PO Token desligado (sem downloads)")

    def status(self):
        if not self.enabled():
            return "off"
        return "running" if self.alive() else "stopped"


pot = PotProvider()

_cookie_lock = threading.Lock()
_cookie_file = None
_cookies_first_until = 0.0


def cookies_first():
    """True enquanto o servidor estiver marcado pelo YouTube e os cookies estiverem resolvendo."""
    return time.monotonic() < _cookies_first_until and cookie_file() is not None


def remember_cookies_worked():
    global _cookies_first_until
    if time.monotonic() >= _cookies_first_until:
        log(f"o YouTube só liberou com cookies; próximos pedidos já vão com eles por {COOKIES_FIRST_SEC // 60} min")
    _cookies_first_until = time.monotonic() + COOKIES_FIRST_SEC


def forget_cookies_worked():
    global _cookies_first_until
    if _cookies_first_until:
        log("o YouTube recusou os cookies (podem ter expirado: gere um arquivo novo para YTDLP_COOKIES)")
    _cookies_first_until = 0.0


def blocked_message():
    """O que dizer quando nem os cookies (ou a falta deles) passam pela verificação de robô."""
    if cookie_file():
        return "O YouTube recusou os downloads do servidor. Vamos tentar de novo sozinhos."
    return "O YouTube bloqueou o servidor. Abra o Esdras no Mac, na mesma conta, e cole o link lá."


def cookie_file():
    """Grava YTDLP_COOKIES (texto Netscape ou base64) num arquivo temporário."""
    global _cookie_file
    raw = os.environ.get("YTDLP_COOKIES", "").strip()
    if not raw:
        return None
    with _cookie_lock:
        if _cookie_file is None:
            if "\t" not in raw:
                try:
                    raw = base64.b64decode(raw).decode("utf-8")
                except Exception:  # noqa: BLE001
                    pass
            fd, path = tempfile.mkstemp(prefix="cookies-", suffix=".txt")
            with os.fdopen(fd, "w") as f:
                f.write(raw if raw.endswith("\n") else raw + "\n")
            _cookie_file = path
        return _cookie_file


def base_opts(client="default", with_cookies=False, use_pot=False):
    """Opções comuns do yt-dlp.

    Cookies só entram quando pedidos (depois de uma verificação de robô): com cookies o yt-dlp
    deixa de usar clientes que não aceitam login, o que quebraria downloads que funcionam sem eles.
    """
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "socket_timeout": 30,
        "retries": 5,
        "fragment_retries": 5,
        "file_access_retries": 2,
        "extractor_retries": 2,
        # espera crescente entre as tentativas de rede (1 s, 2 s, 4 s... até 20 s)
        "retry_sleep_functions": {"http": lambda n: min(20, 2 ** (n - 1)), "fragment": lambda n: min(20, 2 ** (n - 1))},
        # pequenas pausas entre as requisições de extração (como o preset "-t sleep")
        "sleep_interval_requests": 0.75,
        "cachedir": os.path.join(WORK, "cache"),
    }
    extractor_args = {}
    if client and client != "default":
        extractor_args["youtube"] = {"player_client": [client]}
    if use_pot:
        extractor_args["youtubepot-bgutilhttp"] = {"base_url": [POT_PROVIDER_URL]}
    if extractor_args:
        opts["extractor_args"] = extractor_args
    proxy = os.environ.get("YTDLP_PROXY", "").strip()
    if proxy:
        opts["proxy"] = proxy
    cf = cookie_file() if with_cookies else None
    if cf:
        opts["cookiefile"] = cf
    return opts


def clean_artist(name):
    if not name:
        return ""
    return re.sub(r"\s*-\s*Topic$", "", str(name)).strip()


def thumb(video_id):
    return f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"


def entry_json(e):
    vid = e.get("id") or ""
    artists = e.get("artists") or []
    artist = artists[0] if artists else (e.get("artist") or e.get("channel") or e.get("uploader") or "")
    title = e.get("track") or e.get("title") or vid
    return {
        "id": vid,
        "title": title,
        "artist": clean_artist(artist),
        "durationSec": int(e.get("duration") or 0),
        "thumbnail": thumb(vid),
        "url": f"https://www.youtube.com/watch?v={vid}",
    }


def validate_url(url):
    """Aceita só YouTube/YouTube Music e normaliza para www.youtube.com."""
    try:
        u = urlparse(url.strip())
    except Exception:  # noqa: BLE001
        return None
    host = (u.hostname or "").lower()
    if u.scheme not in ("http", "https") or host not in ALLOWED_HOSTS:
        return None
    q = parse_qs(u.query)
    vid = (q.get("v") or [""])[0]
    lst = (q.get("list") or [""])[0]
    if host == "youtu.be":
        vid = u.path.strip("/").split("/")[0]
    if lst and (u.path.startswith("/playlist") or u.path.startswith("/watch") or not vid):
        # watch?v=X&list=Y e playlist?list=Y viram a playlist inteira
        return f"https://www.youtube.com/playlist?list={lst}"
    if vid:
        return f"https://www.youtube.com/watch?v={vid}"
    if u.path.startswith("/browse/") or u.path.startswith("/channel/"):
        return f"https://www.youtube.com{u.path}"
    return f"https://www.youtube.com{u.path}" + (f"?{u.query}" if u.query else "")


class ApiError(Exception):
    def __init__(self, status, message, detail="", reason="", retryable=None):
        super().__init__(message)
        self.status = status
        self.message = message
        self.detail = detail
        self.reason = reason
        self.retryable = status >= 500 if retryable is None else retryable


# Erros definitivos: repetir não muda nada.
_PERMANENT = (
    ("private video", "private", "Este vídeo ou playlist é privado."),
    ("is private", "private", "Este vídeo ou playlist é privado."),
    ("has been removed", "removed", "Este vídeo foi removido do YouTube."),
    ("account associated with this video has been terminated", "removed", "Este vídeo foi removido do YouTube."),
    ("copyright", "removed", "Este vídeo foi bloqueado por direitos autorais."),
    ("members-only", "members", "Este vídeo é exclusivo para membros do canal."),
    ("join this channel", "members", "Este vídeo é exclusivo para membros do canal."),
    ("confirm your age", "age", "Conteúdo com restrição de idade não pode ser importado."),
    ("age-restricted", "age", "Conteúdo com restrição de idade não pode ser importado."),
    ("inappropriate for some users", "age", "Conteúdo com restrição de idade não pode ser importado."),
    ("not available in your country", "geo", "Este vídeo não está disponível na região do servidor."),
    ("blocked it in your country", "geo", "Este vídeo não está disponível na região do servidor."),
    ("premieres in", "live", "Este vídeo ainda não foi lançado."),
    ("this live event", "live", "Transmissões ao vivo não podem ser importadas."),
    ("is live", "live", "Transmissões ao vivo não podem ser importadas."),
    ("unsupported url", "invalid", "Cole um link válido do YouTube ou YouTube Music."),
    ("incomplete youtube id", "invalid", "Link incompleto. Copie o link inteiro do vídeo."),
    ("http error 404", "not_found", "Link não encontrado. Confira se a playlist ou o vídeo é público e se o link está completo."),
    ("does not exist", "not_found", "Link não encontrado. Confira se a playlist ou o vídeo é público e se o link está completo."),
)

# Erros temporários: o YouTube limitou o IP, pediu verificação ou a rede falhou.
_TRANSIENT = (
    ("sign in to confirm", "bot"),
    ("not a bot", "bot"),
    ("content isn't available", "rate_limited"),
    ("content is not available", "rate_limited"),
    ("this video is not available", "rate_limited"),
    ("video unavailable", "rate_limited"),
    ("try again later", "rate_limited"),
    ("http error 429", "rate_limited"),
    ("too many requests", "rate_limited"),
    ("http error 403", "forbidden"),
    ("requested format is not available", "formats"),
    ("only images are available", "formats"),
    ("timed out", "network"),
    ("timeout", "network"),
    ("connection", "network"),
    ("temporary failure", "network"),
    ("name resolution", "network"),
    ("ssl", "network"),
    ("http error 5", "network"),
    ("unable to download", "network"),
)

TRANSIENT_MESSAGE = {
    "bot": "O YouTube pediu uma verificação ao servidor. Vamos tentar de novo sozinhos em alguns minutos.",
    "rate_limited": "O YouTube limitou os downloads do servidor por um momento. Vamos tentar de novo sozinhos.",
    "forbidden": "O YouTube recusou o download agora. Vamos tentar de novo sozinhos.",
    "formats": "O YouTube não liberou o áudio agora. Vamos tentar de novo sozinhos.",
    "network": "Falha de rede ao falar com o YouTube. Vamos tentar de novo sozinhos.",
}


def classify(err):
    """Transforma um erro do yt-dlp em ApiError (422 definitivo / 503 temporário)."""
    msg = str(err)
    log(f"yt-dlp: {msg[:500]}")
    low = msg.lower()
    for needle, reason, text in _PERMANENT:
        if needle in low:
            return ApiError(422, text, msg[-400:], reason=reason, retryable=False)
    for needle, reason in _TRANSIENT:
        if needle in low:
            return ApiError(503, TRANSIENT_MESSAGE[reason], msg[-400:], reason=reason, retryable=True)
    if "unavailable" in low or "not available" in low:
        # "indisponível" sem motivo claro: na prática quase sempre é limite de requisições
        return ApiError(503, TRANSIENT_MESSAGE["rate_limited"], msg[-400:], reason="rate_limited", retryable=True)
    return ApiError(503, "Não foi possível acessar o YouTube agora. Vamos tentar de novo sozinhos.", msg[-400:], reason="unknown", retryable=True)


def oembed(url):
    """Título e canal de um vídeo pela API pública de incorporação (oEmbed) do YouTube. Serve para o
    link entrar na biblioteca quando a leitura completa é recusada; a duração fica desconhecida."""
    vid = (parse_qs(urlparse(url).query).get("v") or [""])[0]
    if not VIDEO_ID_RE.match(vid):
        return None
    try:
        q = urlencode({"url": f"https://www.youtube.com/watch?v={vid}", "format": "json"})
        with urllib.request.urlopen(f"https://www.youtube.com/oembed?{q}", timeout=10) as r:
            d = json.load(r)
    except Exception as e:  # noqa: BLE001
        log(f"oembed {vid}: {e!r}")
        return None
    e = entry_json({"id": vid, "title": d.get("title"), "channel": d.get("author_name")})
    return {"kind": "video", "id": vid, "title": e["title"], "author": e["artist"], "entries": [e]}


def resolve(url):
    try:
        return _resolve(url)
    except ApiError as e:
        basic = oembed(validate_url(url)) if e.reason in ("bot", "rate_limited") else None
        if basic is None:
            raise
        return basic


def _resolve(url):
    url = validate_url(url)
    if not url:
        raise ApiError(400, "Cole um link válido do YouTube ou YouTube Music.")
    use_pot = pot.ensure()
    info = None
    last = None
    for attempt in range(2):
        with_cookies = cookies_first() or (last is not None and last.reason == "bot" and cookie_file() is not None)
        opts = base_opts(with_cookies=with_cookies, use_pot=use_pot)
        opts.update({"extract_flat": "in_playlist", "skip_download": True, "playlistend": MAX_PLAYLIST})
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=False)
            if with_cookies:
                remember_cookies_worked()
            break
        except yt_dlp.utils.DownloadError as e:
            last = classify(e)
            if last.reason == "bot" and with_cookies:
                forget_cookies_worked()
            if last.retryable and last.reason == "bot" and attempt == 0 and not with_cookies and not cookie_file():
                # sem cookies não há o que tentar de diferente: repetir só piora a marcação do IP
                last.message = blocked_message()
                raise last
            if not last.retryable or attempt == 1:
                if last.retryable:
                    last.message = blocked_message() if last.reason == "bot" else "O YouTube está limitando o servidor agora. Tente de novo em alguns minutos."
                raise last
            time.sleep(2.5)
    if not info:
        raise ApiError(422, "Nada encontrado neste link.")
    if info.get("_type") == "playlist" or info.get("entries") is not None:
        entries = []
        for e in info.get("entries") or []:
            if not e or not VIDEO_ID_RE.match(str(e.get("id") or "")):
                continue
            entries.append(entry_json(e))
        return {
            "kind": "playlist",
            "id": info.get("id") or "",
            "title": info.get("title") or "Playlist",
            "author": clean_artist(info.get("uploader") or info.get("channel") or ""),
            "entries": entries,
        }
    e = entry_json(info)
    return {"kind": "video", "id": e["id"], "title": e["title"], "author": e["artist"], "entries": [e]}


_dl_sem = threading.BoundedSemaphore(MAX_PARALLEL_DOWNLOADS)
_dl_gap_lock = threading.Lock()
_dl_last_start = 0.0
_dl_waiting = 0


def _wait_turn():
    """Espaça o início dos downloads (evita rajadas que o YouTube bloqueia)."""
    global _dl_last_start
    with _dl_gap_lock:
        wait = _dl_last_start + DOWNLOAD_GAP_SEC - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        _dl_last_start = time.monotonic()


def _download_once(video_id, tmp, client, with_cookies, use_pot):
    opts = base_opts(client=client, with_cookies=with_cookies, use_pot=use_pot)
    opts.update({
        # m4a (AAC) primeiro: é o que o separador lê mais rápido e não precisa de conversão
        "format": "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio/best",
        "outtmpl": os.path.join(tmp, "audio.%(ext)s"),
        "noplaylist": True,
        "match_filter": yt_dlp.utils.match_filter_func(f"duration <= {MAX_DURATION} & !is_live"),
        # o YouTube estrangula downloads feitos numa requisição só: pedaços de 10 MB vêm na
        # velocidade cheia; abaixo de 60 KB/s o yt-dlp pede um link novo em vez de esperar
        "http_chunk_size": 10 << 20,
        "throttledratelimit": 60_000,
        "concurrent_fragment_downloads": 3,
        "max_filesize": MAX_DOWNLOAD_BYTES,
        "continuedl": False,
        "updatetime": False,
    })
    with yt_dlp.YoutubeDL(opts) as ydl:
        return ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=True)


def download(video_id):
    if not VIDEO_ID_RE.match(video_id or ""):
        raise ApiError(400, "ID de vídeo inválido.", retryable=False)
    global _dl_waiting
    with _dl_gap_lock:
        _dl_waiting += 1
    try:
        with _dl_sem:
            _wait_turn()
            return _download_with_fallbacks(video_id)
    finally:
        with _dl_gap_lock:
            _dl_waiting -= 1


def probe_duration(path):
    """Duração real do arquivo (ffprobe), ou 0 se não der para ler."""
    try:
        p = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
                           capture_output=True, text=True, timeout=60)
        return float(p.stdout.strip() or 0) if p.returncode == 0 else 0.0
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return 0.0


def _download_with_fallbacks(video_id):
    """Tenta os clientes de CLIENT_FALLBACKS; depois de uma verificação de robô, usa cookies (se houver)."""
    use_pot = pot.ensure()
    plan = [(c, False) for c in CLIENT_FALLBACKS] or [("default", False)]
    if cookies_first():
        plan = [("default", True)] + plan
    last = None
    i = 0
    while i < len(plan):
        client, with_cookies = plan[i]
        i += 1
        tmp = tempfile.mkdtemp(prefix="dl-", dir=WORK)
        started = time.monotonic()
        try:
            info = _download_once(video_id, tmp, client, with_cookies, use_pot)
        except yt_dlp.utils.DownloadError as e:
            shutil.rmtree(tmp, ignore_errors=True)
            last = classify(e)
            log(f"{video_id} cliente={client} cookies={with_cookies}: {last.reason}")
            if not last.retryable:
                raise last
            if last.reason == "bot":
                if with_cookies:
                    forget_cookies_worked()
                elif cookie_file() and not any(c for _, c in plan):
                    plan.append(("default", True))
            if i < len(plan):
                time.sleep(2.0)
            continue
        except BaseException:
            shutil.rmtree(tmp, ignore_errors=True)
            raise
        files = [f for f in os.listdir(tmp) if f.startswith("audio.") and not f.endswith((".part", ".ytdl"))]
        if not info or not files:
            shutil.rmtree(tmp, ignore_errors=True)
            if info and (info.get("duration") or 0) > MAX_DURATION:
                raise ApiError(422, f"Música muito longa (máximo {MAX_DURATION // 60} minutos).", reason="too_long", retryable=False)
            if info and info.get("is_live"):
                raise ApiError(422, "Transmissões ao vivo não podem ser importadas.", reason="live", retryable=False)
            raise ApiError(503, "O YouTube não entregou o áudio. Vamos tentar de novo sozinhos.", reason="empty", retryable=True)
        path = os.path.join(tmp, files[0])
        size = os.path.getsize(path)
        # confere se o áudio veio inteiro: um download cortado viraria uma música pela metade
        expected = float(info.get("duration") or 0)
        got = probe_duration(path)
        if size < 16 * 1024 or (got > 0 and expected > 0 and got < expected * 0.97 - 2):
            shutil.rmtree(tmp, ignore_errors=True)
            log(f"{video_id} cliente={client}: áudio incompleto ({size} bytes, {got:.0f}s de {expected:.0f}s)")
            last = ApiError(503, "O áudio baixado veio incompleto. Vamos tentar de novo sozinhos.", reason="empty", retryable=True)
            continue
        ext = files[0].rsplit(".", 1)[-1].lower()
        meta = entry_json(info)
        if not meta["durationSec"]:
            meta["durationSec"] = int(got)
        took = max(time.monotonic() - started, 0.01)
        log(f"{video_id} baixado: {size >> 10} KB em {took:.1f}s ({size / took / 1024:.0f} KB/s), {got:.0f}s de áudio, .{ext}, "
            f"cliente={client}{' com cookies' if with_cookies else ''}")
        if with_cookies:
            remember_cookies_worked()
        return tmp, path, ext, meta
    if last is not None and last.reason == "bot":
        last.message = blocked_message()
    raise last or ApiError(503, "Não foi possível baixar o áudio agora.", reason="unknown", retryable=True)


# ---------- processamento de áudio (ffmpeg + rubberband) ----------

MAX_INPUT_BYTES = 80 << 20
_ff_sem = threading.BoundedSemaphore(MAX_PARALLEL_FFMPEG)


def fetch_to(url, path):
    u = urlparse(url)
    if u.scheme not in ("http", "https"):
        raise ApiError(400, "URL de entrada inválida.")
    req = urllib.request.Request(url, headers={"User-Agent": "esdras-media/2.0"})
    last = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=120) as res, open(path, "wb") as f:
                total = 0
                while True:
                    chunk = res.read(1 << 16)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_INPUT_BYTES:
                        raise ApiError(413, "Arquivo de entrada muito grande.")
                    f.write(chunk)
            return
        except ApiError:
            raise
        except urllib.error.HTTPError as e:
            if e.code < 500:
                raise ApiError(422, "A faixa de origem não está mais disponível.", str(e), retryable=False)
            last = e
        except Exception as e:  # noqa: BLE001 — rede: tenta de novo
            last = e
        time.sleep(1.5 * (attempt + 1))
    raise ApiError(503, "Não foi possível ler a faixa de origem.", repr(last), reason="network", retryable=True)


_has_rubberband = None


def has_rubberband():
    global _has_rubberband
    if _has_rubberband is None:
        try:
            out = subprocess.run(["ffmpeg", "-hide_banner", "-filters"], capture_output=True, text=True, timeout=20).stdout
            _has_rubberband = " rubberband " in out
        except Exception:  # noqa: BLE001
            _has_rubberband = False
        log(f"rubberband disponível: {_has_rubberband}")
    return _has_rubberband


def atempo_chain(factor):
    """atempo aceita 0.5..2.0 por estágio; encadeia quando preciso."""
    stages = []
    while factor > 2.0:
        stages.append("atempo=2.0")
        factor /= 2.0
    while factor < 0.5:
        stages.append("atempo=0.5")
        factor /= 0.5
    stages.append(f"atempo={factor:.6f}")
    return ",".join(stages)


def rubberband_filter(semitones, tempo=1.0, formant=False):
    """Muda o tom sem mudar o andamento (e vice-versa).

    Usa o rubberband (alta qualidade) quando o ffmpeg tem suporte; senão,
    reamostra (asetrate) e corrige o andamento com atempo."""
    if not semitones and abs(tempo - 1.0) <= 1e-3:
        return None
    if not has_rubberband():
        sr = 44100
        ratio = 2 ** (semitones / 12)
        chain = [f"aresample={sr}"]
        if semitones:
            chain += [f"asetrate={sr * ratio:.3f}", f"aresample={sr}"]
        chain.append(atempo_chain(tempo / ratio))
        return ",".join(chain)
    parts = []
    if semitones:
        parts.append(f"pitch={2 ** (semitones / 12):.6f}")
    if abs(tempo - 1.0) > 1e-3:
        parts.append(f"tempo={tempo:.4f}")
    if not parts:
        return None
    parts.append("pitchq=quality")
    if formant:
        parts.append("formant=preserved")
    return "rubberband=" + ":".join(parts)


def run_ffmpeg(args):
    # uma thread por processo: quem limita a CPU é a fila (_ff_sem), não cada ffmpeg por conta própria
    cmd = ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
           "-filter_threads", "1", "-filter_complex_threads", "1"] + args
    with _ff_sem:
        try:
            p = subprocess.run(cmd, capture_output=True, text=True, timeout=900)
        except subprocess.TimeoutExpired:
            raise ApiError(503, "O processamento do áudio demorou demais.", reason="timeout", retryable=True)
    if p.returncode != 0:
        log(f"ffmpeg falhou: {p.stderr[-800:]}")
        raise ApiError(422, "Falha ao processar o áudio.", p.stderr[-600:])


def process(body):
    op = body.get("op")
    try:
        semitones = int(body.get("semitones") or 0)
        tempo = float(body.get("tempo") or 1.0)
    except (TypeError, ValueError):
        raise ApiError(400, "Parâmetros inválidos.")
    if not -12 <= semitones <= 12 or not 0.5 <= tempo <= 1.5:
        raise ApiError(400, "Parâmetros fora do intervalo.")
    tmp = tempfile.mkdtemp(prefix="proc-", dir=WORK)
    out = os.path.join(tmp, "out.mp3")
    try:
        if op == "pitch":
            src = os.path.join(tmp, "in")
            fetch_to(str(body.get("url") or ""), src)
            filt = rubberband_filter(semitones, 1.0, bool(body.get("formant")))
            args = ["-i", src]
            if filt:
                args += ["-af", filt]
            run_ffmpeg(args + ["-vn", "-threads", "1", "-codec:a", "libmp3lame", "-b:a", "192k", out])
        elif op == "mix":
            inputs = body.get("inputs") or []
            if not isinstance(inputs, list) or not 1 <= len(inputs) <= 8:
                raise ApiError(400, "Faixas inválidas.")
            args, chains, labels = [], [], []
            for i, inp in enumerate(inputs):
                src = os.path.join(tmp, f"in{i}")
                fetch_to(str(inp.get("url") or ""), src)
                try:
                    vol = max(0.0, min(1.5, float(inp.get("volume", 1.0))))
                except (TypeError, ValueError):
                    raise ApiError(400, "Volume inválido.")
                args += ["-i", src]
                chains.append(f"[{i}:a]volume={vol:.3f}[a{i}]")
                labels.append(f"[a{i}]")
            graph = ";".join(chains) + ";" + "".join(labels) + f"amix=inputs={len(inputs)}:normalize=0:duration=longest[m]"
            filt = rubberband_filter(semitones, tempo)
            last = "m"
            if filt:
                graph += f";[m]{filt}[r]"
                last = "r"
            graph += f";[{last}]alimiter=limit=0.97[o]"
            run_ffmpeg(args + ["-filter_complex", graph, "-map", "[o]", "-threads", "1",
                               "-codec:a", "libmp3lame", "-b:a", "256k", out])
        else:
            raise ApiError(400, "Operação desconhecida.")
        return tmp, out
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise


class Handler(BaseHTTPRequestHandler):
    server_version = "esdras-media/2.0"

    def log_message(self, fmt, *args):
        line = str(args[0]) if args else ""
        if "/health" in line:
            return
        log(fmt % args)

    def _json(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _file(self, path, content_type, headers=None):
        with open(path, "rb") as f:
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(os.fstat(f.fileno()).st_size))
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            shutil.copyfileobj(f, self.wfile, 1 << 16)

    def _authorized(self):
        return not INTERNAL_TOKEN or self.headers.get("X-Internal-Token") == INTERNAL_TOKEN

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 1 << 16:
            raise ApiError(413, "Corpo muito grande.")
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except Exception:  # noqa: BLE001
            raise ApiError(400, "JSON inválido.")
        if not isinstance(body, dict):
            raise ApiError(400, "JSON inválido.")
        return body

    def do_GET(self):
        if urlparse(self.path).path == "/health":
            return self._json(200, {
                "ok": True,
                "yt_dlp": yt_dlp.version.__version__,
                "active": _active,
                "downloads_waiting": _dl_waiting,
                "pot_provider": pot.status(),
                "cookies": cookie_file() is not None,
                "cookies_first": cookies_first(),
            })
        self._json(404, {"error": "not found"})

    def do_POST(self):
        path = urlparse(self.path).path
        if not self._authorized():
            return self._json(401, {"error": "unauthorized"})
        try:
            if path == "/resolve":
                body = self._body()
                with busy(youtube=True):
                    return self._json(200, resolve(str(body.get("url") or "")))
            if path == "/download":
                body = self._body()
                with busy(youtube=True):
                    tmp, fpath, ext, meta = download(str(body.get("id") or ""))
                    try:
                        self._file(fpath, EXT_TYPES.get(ext, "application/octet-stream"), {
                            "X-Ext": ext,
                            "X-Meta": base64.b64encode(json.dumps(meta).encode()).decode(),
                        })
                    finally:
                        shutil.rmtree(tmp, ignore_errors=True)
                return
            if path == "/process":
                body = self._body()
                with busy():
                    tmp, fpath = process(body)
                    try:
                        self._file(fpath, "audio/mpeg")
                    finally:
                        shutil.rmtree(tmp, ignore_errors=True)
                return
            self._json(404, {"error": "not found"})
        except ApiError as e:
            self._json(e.status, {"error": e.message, "detail": e.detail, "reason": e.reason, "retryable": e.retryable})
        except (BrokenPipeError, ConnectionResetError):
            log("o cliente desligou antes do fim da resposta")
        except Exception as e:  # noqa: BLE001
            log(f"erro inesperado: {e!r}")
            self._json(500, {"error": "Erro interno no serviço de mídia.", "retryable": True, "reason": "internal"})


# ---------- manutenção: provedor ocioso e atualização do yt-dlp ----------


def _pip(*args):
    return subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "--no-input", "--disable-pip-version-check",
                           "--root-user-action=ignore", *args], capture_output=True, text=True, timeout=900)


def _disk_version():
    """Versão do yt-dlp instalada em disco (num processo novo: também prova que ela importa)."""
    p = subprocess.run([sys.executable, "-c", "import yt_dlp, yt_dlp.version as v; yt_dlp.YoutubeDL({'quiet': True}).close(); print(v.__version__)"],
                       capture_output=True, text=True, timeout=120)
    return p.stdout.strip() if p.returncode == 0 else ""


def update_ytdlp():
    current = yt_dlp.version.__version__
    p = _pip("--upgrade", "yt-dlp[default]")
    if p.returncode != 0:
        log(f"atualização do yt-dlp falhou: {p.stderr[-300:]}")
        return
    new = _disk_version()
    if not new:
        log(f"a versão nova do yt-dlp não funcionou; voltando para a {current}")
        _pip(f"yt-dlp[default]=={current}")
        return
    if new == current:
        return
    log(f"yt-dlp atualizado: {current} -> {new}; reiniciando quando o serviço ficar ocioso")
    while True:
        with _state:
            if _active == 0:
                pot.stop()
                sys.stdout.flush()
                os.execv(sys.executable, [sys.executable, os.path.abspath(__file__)])
        time.sleep(5)


def maintenance():
    next_update = time.monotonic() + 90
    while True:
        time.sleep(30)
        try:
            pot.reap()
            if AUTO_UPDATE and time.monotonic() >= next_update:
                next_update = time.monotonic() + UPDATE_EVERY_SEC
                update_ytdlp()
        except Exception as e:  # noqa: BLE001
            log(f"manutenção: {e!r}")


def make_server(port, handler):
    """Escuta em IPv4 e IPv6 (a rede privada entre os serviços pode usar qualquer um dos dois)."""
    class DualStack(ThreadingHTTPServer):
        address_family = socket.AF_INET6
        daemon_threads = True

        def server_bind(self):
            self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
            super().server_bind()

    try:
        return DualStack(("::", port), handler)
    except OSError:
        server = ThreadingHTTPServer(("0.0.0.0", port), handler)
        server.daemon_threads = True
        return server


def main():
    shutil.rmtree(WORK, ignore_errors=True)  # sobras de antes de um reinício
    os.makedirs(WORK, exist_ok=True)
    threading.Thread(target=maintenance, daemon=True).start()
    log(f"ouvindo na porta {PORT} (yt-dlp {yt_dlp.version.__version__}; {MAX_PARALLEL_DOWNLOADS} download e "
        f"{MAX_PARALLEL_FFMPEG} ffmpeg por vez; PO Token: {pot.status()}; atualização automática: {'sim' if AUTO_UPDATE else 'não'}; "
        f"cookies: {'sim' if cookie_file() else 'não'}; proxy: {'sim' if os.environ.get('YTDLP_PROXY', '').strip() else 'não'}; "
        f"clientes: {', '.join(CLIENT_FALLBACKS)})")
    server = make_server(PORT, Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        pot.stop()


if __name__ == "__main__":
    main()
