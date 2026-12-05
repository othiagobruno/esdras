"""Esdras separator — servidor HTTP que separa músicas com Demucs (htdemucs_6s) em CPU.

Jobs assíncronos (a separação leva alguns minutos):
  POST   /jobs              {"id": "...", "url": "https://..."}  -> 202, entra na fila
  GET    /jobs/<id>         -> {"status": "queued|running|done|failed", "progress": 0-100,
                                "position": <músicas na frente>, "error", "stems": [...]}
  GET    /jobs/<id>/<stem>  -> MP3 da faixa (Content-Length conhecido)
  DELETE /jobs/<id>         -> apaga os arquivos
  GET    /health            -> {"ok", "model", "active": jobs na fila + rodando}
Todas as rotas (menos /health) exigem X-Internal-Token quando INTERNAL_TOKEN está definido.

Uma fila FIFO explícita alimenta MAX_PARALLEL workers (padrão 1: o Demucs já usa todos os
núcleos). Assim, uma playlist grande vira uma fila ordenada, com a posição de cada música.
"""

import json
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

PORT = int(os.environ.get("PORT", "8080"))
INTERNAL_TOKEN = os.environ.get("INTERNAL_TOKEN", "")
MODEL = os.environ.get("DEMUCS_MODEL", "htdemucs_6s")
WORK = os.environ.get("WORK_DIR", "/tmp/esdras-sep")
MAX_INPUT = 80 << 20
MAX_PARALLEL = max(1, int(os.environ.get("MAX_PARALLEL", "1")))
# mata o Demucs se ele ficar este tempo sem imprimir nada (travado)
STALL_SEC = int(os.environ.get("STALL_SEC", "900"))
STEMS = ["vocals", "guitar", "drums", "bass", "piano", "other"]
ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,64}$")
PCT_RE = re.compile(r"(\d{1,3})%\|")

jobs = {}
pending = []  # ids na fila, em ordem
lock = threading.Lock()
work_q = queue.Queue()


def set_job(jid, **kw):
    with lock:
        jobs.setdefault(jid, {"status": "queued", "progress": 0, "error": "", "stems": []}).update(kw)


def job_view(jid):
    with lock:
        job = dict(jobs.get(jid) or {})
        if not job:
            return None
        # músicas na frente = as que estão separando agora + as que estão antes na fila
        running = sum(1 for v in jobs.values() if v["status"] == "running")
        position = running + pending.index(jid) if jid in pending else 0
    return {
        "status": job["status"],
        "progress": job["progress"],
        "position": position,
        "error": job["error"],
        "stems": job["stems"],
    }


def fetch(url, path):
    u = urlparse(url)
    if u.scheme not in ("http", "https"):
        raise ValueError("URL inválida")
    last = None
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "esdras-separator/1.1"})
            total = 0
            with urllib.request.urlopen(req, timeout=180) as res, open(path, "wb") as f:
                while True:
                    chunk = res.read(1 << 16)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_INPUT:
                        raise ValueError("arquivo muito grande")
                    f.write(chunk)
            if total < 1024:
                raise ValueError("arquivo vazio")
            return
        except ValueError:
            raise
        except Exception as e:  # noqa: BLE001 — rede: tenta de novo
            last = e
            print(f"[sep] download da entrada falhou (tentativa {attempt + 1}): {e!r}", flush=True)
            time.sleep(3 * (attempt + 1))
    raise RuntimeError(f"não foi possível baixar o áudio: {last!r}")


def run_demucs(jid, src, outdir):
    cmd = [
        sys.executable, "-m", "demucs", "-n", MODEL, "--mp3", "--mp3-bitrate", "256",
        "--filename", "{stem}.{ext}", "-o", outdir, src,
    ]
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
    last_output = [time.monotonic()]
    killed = [False]

    def watchdog():
        while p.poll() is None:
            time.sleep(10)
            if time.monotonic() - last_output[0] > STALL_SEC and p.poll() is None:
                print(f"[sep] {jid}: Demucs sem saída há {STALL_SEC}s, encerrando", flush=True)
                killed[0] = True
                p.kill()

    threading.Thread(target=watchdog, daemon=True).start()
    buf = ""
    tail = []
    while True:
        ch = p.stdout.read(1)
        if not ch:
            break
        last_output[0] = time.monotonic()
        buf += ch
        if ch in "\r\n":
            m = PCT_RE.findall(buf)
            if m:
                set_job(jid, progress=max(3, min(99, int(m[-1]))))
            line = buf.strip()
            if line:
                tail = (tail + [line])[-20:]
            buf = ""
    code = p.wait()
    if code != 0:
        print(f"[sep] demucs falhou ({code}): {' | '.join(tail)[-1500:]}", flush=True)
        low = " ".join(tail).lower()
        if killed[0]:
            raise RuntimeError("a separação travou")
        if "memory" in low or code in (-9, 137):
            raise RuntimeError("memória insuficiente para separar esta música")
        raise RuntimeError("falha na separação")


def process(jid, url):
    base = os.path.join(WORK, jid)
    shutil.rmtree(base, ignore_errors=True)
    os.makedirs(base, exist_ok=True)
    src = os.path.join(base, "input")
    try:
        set_job(jid, status="running", progress=1)
        fetch(url, src)
        set_job(jid, progress=3)
        run_demucs(jid, src, os.path.join(base, "out"))
        outdir = os.path.join(base, "out", MODEL)
        found = [s for s in STEMS if os.path.exists(os.path.join(outdir, f"{s}.mp3"))]
        if not found:
            raise RuntimeError("nenhuma faixa gerada")
        os.remove(src)
        set_job(jid, status="done", progress=100, stems=found, dir=outdir, finished=time.time())
        print(f"[sep] {jid} pronto: {found}", flush=True)
    except Exception as e:  # noqa: BLE001
        print(f"[sep] {jid} erro: {e!r}", flush=True)
        shutil.rmtree(base, ignore_errors=True)
        set_job(jid, status="failed", error=str(e), finished=time.time())


def worker():
    while True:
        jid, url = work_q.get()
        with lock:
            if jid in pending:
                pending.remove(jid)
            cancelled = jid not in jobs
        try:
            if not cancelled:
                process(jid, url)
        finally:
            work_q.task_done()


def janitor():
    """Apaga jobs esquecidos depois de 1 hora."""
    while True:
        time.sleep(300)
        now = time.time()
        with lock:
            old = [j for j, v in jobs.items() if v.get("finished") and now - v["finished"] > 3600]
        for j in old:
            shutil.rmtree(os.path.join(WORK, j), ignore_errors=True)
            with lock:
                jobs.pop(j, None)


def active_count():
    with lock:
        return sum(1 for v in jobs.values() if v["status"] in ("queued", "running"))


class Handler(BaseHTTPRequestHandler):
    server_version = "esdras-separator/1.1"

    def log_message(self, fmt, *args):
        line = str(args[0]) if args else ""
        code = str(args[1]) if len(args) > 1 else ""
        # o worker consulta o status a cada poucos segundos: não polui o log com isso
        if "/health" in line or (line.startswith("GET /jobs/") and line.count("/") <= 3 and code == "200"):
            return
        print("[sep] " + (fmt % args), flush=True)

    def _json(self, status, obj):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _auth(self):
        if INTERNAL_TOKEN and self.headers.get("X-Internal-Token") != INTERNAL_TOKEN:
            self._json(401, {"error": "unauthorized"})
            return False
        return True

    def _parts(self):
        return [p for p in urlparse(self.path).path.split("/") if p]

    def do_GET(self):
        parts = self._parts()
        if parts == ["health"]:
            return self._json(200, {"ok": True, "model": MODEL, "active": active_count()})
        if not self._auth():
            return
        if len(parts) >= 2 and parts[0] == "jobs":
            if len(parts) == 2:
                view = job_view(parts[1])
                if not view:
                    return self._json(404, {"error": "job não encontrado"})
                return self._json(200, view)
            with lock:
                job = dict(jobs.get(parts[1]) or {})
            stem = parts[2]
            if job.get("status") != "done" or stem not in job.get("stems", []):
                return self._json(404, {"error": "faixa indisponível"})
            path = os.path.join(job["dir"], f"{stem}.mp3")
            if not os.path.exists(path):
                return self._json(404, {"error": "faixa indisponível"})
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Content-Length", str(os.path.getsize(path)))
            self.end_headers()
            with open(path, "rb") as f:
                shutil.copyfileobj(f, self.wfile, 1 << 16)
            return
        self._json(404, {"error": "not found"})

    def do_POST(self):
        if not self._auth():
            return
        if self._parts() != ["jobs"]:
            return self._json(404, {"error": "not found"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(min(n, 1 << 16)) or b"{}")
        except Exception:
            return self._json(400, {"error": "JSON inválido"})
        jid, url = str(body.get("id") or ""), str(body.get("url") or "")
        if not ID_RE.match(jid) or not url:
            return self._json(400, {"error": "id/url inválidos"})
        with lock:
            cur = jobs.get(jid)
            if cur and cur.get("status") in ("queued", "running", "done"):
                return self._json(202, {"id": jid, "status": cur["status"]})
            jobs[jid] = {"status": "queued", "progress": 0, "error": "", "stems": []}
            pending.append(jid)
        work_q.put((jid, url))
        self._json(202, {"id": jid, "status": "queued"})

    def do_DELETE(self):
        if not self._auth():
            return
        parts = self._parts()
        if len(parts) == 2 and parts[0] == "jobs":
            with lock:
                job = jobs.get(parts[1])
                running = job is not None and job.get("status") == "running"
                if not running:
                    jobs.pop(parts[1], None)
                    if parts[1] in pending:
                        pending.remove(parts[1])
            if not running:
                shutil.rmtree(os.path.join(WORK, parts[1]), ignore_errors=True)
            return self._json(200, {"ok": True})
        self._json(404, {"error": "not found"})


if __name__ == "__main__":
    os.makedirs(WORK, exist_ok=True)
    threading.Thread(target=janitor, daemon=True).start()
    for _ in range(MAX_PARALLEL):
        threading.Thread(target=worker, daemon=True).start()
    print(f"[sep] ouvindo na porta {PORT} (modelo {MODEL}, {MAX_PARALLEL} por vez)", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
