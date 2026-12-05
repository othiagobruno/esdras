"""Esdras ytdl — servidor HTTP mínimo que usa yt-dlp para resolver e baixar áudio
de links do YouTube e YouTube Music (vídeos, músicas e playlists).

Rotas (todas exigem o header X-Internal-Token quando INTERNAL_TOKEN está definido):
  GET  /health
  POST /resolve   {"url": "..."}          -> metadados da música ou da playlist
  POST /download  {"id": "<videoId>"}     -> bytes do áudio (Content-Length conhecido)
  POST /process   {"op": "pitch", "url", "semitones", "formant"}
                  {"op": "mix", "inputs": [{"url","volume"}], "semitones", "tempo"}
                  -> MP3 processado com ffmpeg + rubberband

Erros: {"error": "<mensagem>", "retryable": bool, "reason": "..."}.
  - 422 = definitivo (vídeo privado, removido, longo demais...): não adianta repetir.
  - 503 = temporário (o YouTube limitou o servidor, pediu verificação de robô, rede...):
          o worker repete mais tarde, de preferência em outra instância (outro IP).
"""

import base64
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import yt_dlp

PORT = int(os.environ.get("PORT", "8080"))
INTERNAL_TOKEN = os.environ.get("INTERNAL_TOKEN", "")
MAX_DURATION = int(os.environ.get("MAX_DURATION_SEC", str(20 * 60)))
MAX_PLAYLIST = int(os.environ.get("MAX_PLAYLIST_ITEMS", "200"))
# O YouTube limita rajadas de downloads por IP ("This video is not available" / "content isn't
# available, try again later"). Cada instância baixa no máximo MAX_PARALLEL_DOWNLOADS por vez e
# espera DOWNLOAD_GAP_SEC entre o início de um download e o próximo.
MAX_PARALLEL_DOWNLOADS = max(1, int(os.environ.get("MAX_PARALLEL_DOWNLOADS", "1")))
DOWNLOAD_GAP_SEC = float(os.environ.get("DOWNLOAD_GAP_SEC", "4"))
# Clientes do YouTube tentados em sequência quando o anterior falha de forma temporária.
# "default" = escolha do yt-dlp; "mweb" funciona bem com PO Token (provedor bgutil).
CLIENT_FALLBACKS = [c.strip() for c in os.environ.get("YTDLP_CLIENT_FALLBACKS", "default;mweb").split(";") if c.strip()]
POT_PROVIDER_URL = os.environ.get("POT_PROVIDER_URL", "http://127.0.0.1:4416").strip()
ALLOWED_HOSTS = {
    "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be",
}
VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
EXT_TYPES = {"m4a": "audio/mp4", "webm": "audio/webm", "opus": "audio/ogg", "mp3": "audio/mpeg", "ogg": "audio/ogg"}

_cookie_lock = threading.Lock()
_cookie_file = None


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
                except Exception:
                    pass
            fd, path = tempfile.mkstemp(prefix="cookies-", suffix=".txt")
            with os.fdopen(fd, "w") as f:
                f.write(raw if raw.endswith("\n") else raw + "\n")
            _cookie_file = path
        return _cookie_file


def base_opts(client="default", with_cookies=False):
    """Opções comuns do yt-dlp.

    Cookies só entram quando pedidos (depois de uma verificação de robô): com cookies o yt-dlp
    deixa de usar clientes que não aceitam login, o que quebraria downloads que funcionam sem eles.
    """
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "socket_timeout": 30,
        "retries": 3,
        "fragment_retries": 3,
        "extractor_retries": 2,
        # pequenas pausas entre as requisições de extração (como o preset "-t sleep")
        "sleep_interval_requests": 0.75,
        "cachedir": "/tmp/yt-dlp-cache",
    }
    extractor_args = {}
    if client and client != "default":
        extractor_args["youtube"] = {"player_client": [client]}
    if POT_PROVIDER_URL:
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
    except Exception:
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
    print(f"[ytdl] yt-dlp: {msg[:500]}", flush=True)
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


def friendly(err):
    return classify(err).message


def resolve(url):
    url = validate_url(url)
    if not url:
        raise ApiError(400, "Cole um link válido do YouTube ou YouTube Music.")
    info = None
    last = None
    for attempt in range(2):
        opts = base_opts(with_cookies=attempt > 0 and last is not None and last.reason == "bot")
        opts.update({"extract_flat": "in_playlist", "skip_download": True, "playlistend": MAX_PLAYLIST})
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=False)
            break
        except yt_dlp.utils.DownloadError as e:
            last = classify(e)
            if not last.retryable or attempt == 1:
                if last.retryable:
                    last.message = "O YouTube está limitando o servidor agora. Tente de novo em alguns minutos."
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
    """Espaça o início dos downloads desta instância (evita rajadas que o YouTube bloqueia)."""
    global _dl_last_start
    with _dl_gap_lock:
        wait = _dl_last_start + DOWNLOAD_GAP_SEC - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        _dl_last_start = time.monotonic()


def _download_once(video_id, tmp, client, with_cookies):
    opts = base_opts(client=client, with_cookies=with_cookies)
    opts.update({
        "format": "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio/best",
        "outtmpl": os.path.join(tmp, "audio.%(ext)s"),
        "noplaylist": True,
        "match_filter": yt_dlp.utils.match_filter_func(f"duration <= {MAX_DURATION} & !is_live"),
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


def _download_with_fallbacks(video_id):
    """Tenta os clientes de CLIENT_FALLBACKS; depois de uma verificação de robô, usa cookies (se houver)."""
    plan = [(c, False) for c in CLIENT_FALLBACKS] or [("default", False)]
    last = None
    i = 0
    while i < len(plan):
        client, with_cookies = plan[i]
        i += 1
        tmp = tempfile.mkdtemp(prefix="dl-")
        try:
            info = _download_once(video_id, tmp, client, with_cookies)
        except yt_dlp.utils.DownloadError as e:
            shutil.rmtree(tmp, ignore_errors=True)
            last = classify(e)
            print(f"[ytdl] {video_id} cliente={client} cookies={with_cookies}: {last.reason}", flush=True)
            if not last.retryable:
                raise last
            if last.reason == "bot" and cookie_file() and not any(c for _, c in plan):
                plan.append(("default", True))
            if i < len(plan):
                time.sleep(2.0)
            continue
        files = [f for f in os.listdir(tmp) if f.startswith("audio.")]
        if not info or not files:
            shutil.rmtree(tmp, ignore_errors=True)
            if info and (info.get("duration") or 0) > MAX_DURATION:
                raise ApiError(422, f"Música muito longa (máximo {MAX_DURATION // 60} minutos).", reason="too_long", retryable=False)
            if info and info.get("is_live"):
                raise ApiError(422, "Transmissões ao vivo não podem ser importadas.", reason="live", retryable=False)
            raise ApiError(503, "O YouTube não entregou o áudio. Vamos tentar de novo sozinhos.", reason="empty", retryable=True)
        path = os.path.join(tmp, files[0])
        if os.path.getsize(path) < 16 * 1024:
            shutil.rmtree(tmp, ignore_errors=True)
            raise ApiError(503, "O áudio baixado veio incompleto. Vamos tentar de novo sozinhos.", reason="empty", retryable=True)
        ext = files[0].rsplit(".", 1)[-1].lower()
        return tmp, path, ext, entry_json(info)
    raise last or ApiError(503, "Não foi possível baixar o áudio agora.", reason="unknown", retryable=True)


# ---------- processamento de áudio (ffmpeg + rubberband) ----------

MAX_INPUT_BYTES = 80 << 20


def fetch_to(url, path):
    u = urlparse(url)
    if u.scheme not in ("http", "https"):
        raise ApiError(400, "URL de entrada inválida.")
    req = urllib.request.Request(url, headers={"User-Agent": "esdras-media/1.0"})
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


_has_rubberband = None


def has_rubberband():
    global _has_rubberband
    if _has_rubberband is None:
        try:
            out = subprocess.run(["ffmpeg", "-hide_banner", "-filters"], capture_output=True, text=True, timeout=20).stdout
            _has_rubberband = " rubberband " in out
        except Exception:
            _has_rubberband = False
        print(f"[ytdl] rubberband disponível: {_has_rubberband}", flush=True)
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
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"] + args
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=900)
    if p.returncode != 0:
        print(f"[ytdl] ffmpeg falhou: {p.stderr[-800:]}", flush=True)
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
    tmp = tempfile.mkdtemp(prefix="proc-")
    out = os.path.join(tmp, "out.mp3")
    try:
        if op == "pitch":
            src = os.path.join(tmp, "in")
            fetch_to(str(body.get("url") or ""), src)
            filt = rubberband_filter(semitones, 1.0, bool(body.get("formant")))
            args = ["-i", src]
            if filt:
                args += ["-af", filt]
            run_ffmpeg(args + ["-vn", "-codec:a", "libmp3lame", "-b:a", "192k", out])
        elif op == "mix":
            inputs = body.get("inputs") or []
            if not isinstance(inputs, list) or not 1 <= len(inputs) <= 8:
                raise ApiError(400, "Faixas inválidas.")
            args, chains, labels = [], [], []
            for i, inp in enumerate(inputs):
                src = os.path.join(tmp, f"in{i}")
                fetch_to(str(inp.get("url") or ""), src)
                vol = max(0.0, min(1.5, float(inp.get("volume", 1.0))))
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
            run_ffmpeg(args + ["-filter_complex", graph, "-map", "[o]", "-codec:a", "libmp3lame", "-b:a", "256k", out])
        else:
            raise ApiError(400, "Operação desconhecida.")
        return tmp, out
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise


class Handler(BaseHTTPRequestHandler):
    server_version = "esdras-ytdl/1.0"

    def log_message(self, fmt, *args):
        print("[ytdl] " + (fmt % args), flush=True)

    def _json(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self):
        return not INTERNAL_TOKEN or self.headers.get("X-Internal-Token") == INTERNAL_TOKEN

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 1 << 16:
            raise ApiError(413, "Corpo muito grande.")
        try:
            return json.loads(self.rfile.read(n) or b"{}")
        except Exception:
            raise ApiError(400, "JSON inválido.")

    def do_GET(self):
        if urlparse(self.path).path == "/health":
            return self._json(200, {
                "ok": True,
                "yt_dlp": yt_dlp.version.__version__,
                "downloads_waiting": _dl_waiting,
                "pot_provider": pot_provider_ok(),
            })
        self._json(404, {"error": "not found"})

    def do_POST(self):
        path = urlparse(self.path).path
        if not self._authorized():
            return self._json(401, {"error": "unauthorized"})
        try:
            if path == "/resolve":
                return self._json(200, resolve(str(self._body().get("url") or "")))
            if path == "/download":
                tmp, fpath, ext, meta = download(str(self._body().get("id") or ""))
                try:
                    size = os.path.getsize(fpath)
                    self.send_response(200)
                    self.send_header("Content-Type", EXT_TYPES.get(ext, "application/octet-stream"))
                    self.send_header("Content-Length", str(size))
                    self.send_header("X-Ext", ext)
                    self.send_header("X-Meta", base64.b64encode(json.dumps(meta).encode()).decode())
                    self.end_headers()
                    with open(fpath, "rb") as f:
                        shutil.copyfileobj(f, self.wfile, 1 << 16)
                finally:
                    shutil.rmtree(tmp, ignore_errors=True)
                return
            if path == "/process":
                tmp, fpath = process(self._body())
                try:
                    self.send_response(200)
                    self.send_header("Content-Type", "audio/mpeg")
                    self.send_header("Content-Length", str(os.path.getsize(fpath)))
                    self.end_headers()
                    with open(fpath, "rb") as f:
                        shutil.copyfileobj(f, self.wfile, 1 << 16)
                finally:
                    shutil.rmtree(tmp, ignore_errors=True)
                return
            self._json(404, {"error": "not found"})
        except ApiError as e:
            self._json(e.status, {"error": e.message, "detail": e.detail, "reason": e.reason, "retryable": e.retryable})
        except Exception as e:  # noqa: BLE001
            print(f"[ytdl] erro inesperado: {e!r}", flush=True)
            self._json(500, {"error": "Erro interno no serviço do YouTube.", "retryable": True, "reason": "internal"})


# ---------- provedor de PO Token (bgutil) ----------

_pot_proc = None


def start_pot_provider():
    """Sobe o servidor bgutil (PO Token) se ele estiver instalado na imagem (POT_PROVIDER_CMD)."""
    global _pot_proc
    cmd = os.environ.get("POT_PROVIDER_CMD", "").strip()
    if not cmd or not POT_PROVIDER_URL:
        return
    try:
        _pot_proc = subprocess.Popen(cmd, shell=True, cwd=os.environ.get("POT_PROVIDER_CWD") or None,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        print(f"[ytdl] provedor de PO Token iniciado (pid {_pot_proc.pid})", flush=True)
    except Exception as e:  # noqa: BLE001
        print(f"[ytdl] provedor de PO Token indisponível: {e!r}", flush=True)


def pot_provider_ok():
    if not POT_PROVIDER_URL:
        return False
    try:
        with urllib.request.urlopen(POT_PROVIDER_URL.rstrip("/") + "/ping", timeout=2) as r:
            return r.status == 200
    except Exception:
        return False


if __name__ == "__main__":
    start_pot_provider()
    print(f"[ytdl] ouvindo na porta {PORT} (yt-dlp {yt_dlp.version.__version__})", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
