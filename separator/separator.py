"""Esdras separator — servidor HTTP que separa músicas com Demucs (htdemucs_6s) em CPU.

  POST   /jobs              {"id", "url", "maxDurationSec"} -> entra na fila (ou reencontra o job)
  GET    /jobs/<id>         -> {"state": "queued|running|done|error", "progress": 0-100,
                                "position": <músicas na frente>, "error", "retryable",
                                "stems": [...], "bpm", "key", "durationSec"}
  GET    /jobs/<id>/<stem>  -> MP3 da faixa
  DELETE /jobs/<id>         -> cancela (mesmo se estiver separando) e apaga os arquivos
  GET    /health            -> {"ok", "model", "active", "engine"}
Todas as rotas (menos /health) exigem X-Internal-Token quando INTERNAL_TOKEN está definido.

Este processo é leve (só a biblioteca padrão do Python). O trabalho pesado fica num processo
filho, o motor (engine.py), que:
  - só existe enquanto há música na fila: depois de IDLE_EXIT_SEC parado ele é encerrado e
    devolve toda a memória do modelo ao servidor;
  - fica aquecido entre uma música e outra (o modelo não é recarregado a cada música);
  - separa uma música por vez, com memória fixa e threads limitadas ao teto de CPU do contêiner;
  - é morto e reiniciado se travar (STALL_SEC sem dar sinal) ou se a música for cancelada.
"""

import json
import os
import queue
import re
import shutil
import socket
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
MAX_INPUT = int(os.environ.get("MAX_INPUT_MB", "300")) << 20
MAX_DURATION = int(os.environ.get("MAX_DURATION_SEC", str(22 * 60)))
IDLE_EXIT_SEC = int(os.environ.get("IDLE_EXIT_SEC", "120"))
# mata o motor se ele ficar este tempo sem dar sinal (cada bloco de ~8 s de música dá um)
STALL_SEC = int(os.environ.get("STALL_SEC", "300"))
KEEP_DONE_SEC = int(os.environ.get("KEEP_DONE_SEC", "3600"))
ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,64}$")
STEM_RE = re.compile(r"^[a-z]{2,12}$")
ENGINE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "engine.py")

jobs = {}  # id -> estado do job
pending = []  # ids na fila, em ordem de chegada
cv = threading.Condition()


def log(msg):
    print(f"[sep] {msg}", flush=True)


class Failed(Exception):
    def __init__(self, message, retryable=True):
        super().__init__(message)
        self.retryable = retryable


class Cancelled(Exception):
    pass


def view(jid):
    with cv:
        job = jobs.get(jid)
        if job is None:
            return None
        running = sum(1 for v in jobs.values() if v["state"] == "running")
        position = running + pending.index(jid) if jid in pending else 0
        return {
            "id": jid,
            "state": job["state"],
            "progress": job["progress"],
            "position": position,
            "error": job["error"],
            "retryable": job["retryable"],
            "stems": job["stems"],
            "bpm": job["bpm"],
            "key": job["key"],
            "durationSec": job["durationSec"],
        }


def update(jid, **fields):
    with cv:
        job = jobs.get(jid)
        if job is not None:
            job.update(fields)


def cancelled(jid):
    with cv:
        job = jobs.get(jid)
        return job is None or job.get("cancel", False)


def fetch(jid, url, path):
    """Baixa o áudio para o disco, em fluxo, com novas tentativas se a rede falhar."""
    if urlparse(url).scheme not in ("http", "https"):
        raise Failed("URL inválida", retryable=False)
    for attempt in range(3):
        if cancelled(jid):
            raise Cancelled()
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "esdras-separator/2.0"})
            total = 0
            with urllib.request.urlopen(req, timeout=120) as res, open(path, "wb") as f:
                while True:
                    chunk = res.read(1 << 16)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_INPUT:
                        raise Failed("Arquivo grande demais para separar.", retryable=False)
                    f.write(chunk)
            if total < 1024:
                raise Failed("O arquivo de áudio está vazio.", retryable=False)
            return
        except Failed:
            raise
        except Exception as e:  # noqa: BLE001 — rede: tenta de novo
            log(f"{jid}: download da entrada falhou (tentativa {attempt + 1}): {e!r}")
            time.sleep(3 * (attempt + 1))
    raise Failed("Não foi possível baixar o áudio para separar.")


class Engine:
    """O processo filho que carrega o modelo e separa."""

    def __init__(self):
        self.proc = None
        self.events = None
        self.lock = threading.Lock()

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def start(self):
        if self.alive():
            return
        env = dict(os.environ, PYTHONUNBUFFERED="1")
        env.setdefault("MALLOC_ARENA_MAX", "2")  # menos fragmentação de memória no glibc
        self.events = queue.Queue()
        # o que o motor escreve em stderr são avisos comuns (tempo de cada música, pico de memória):
        # vão para a saída normal do serviço, para a plataforma não os marcar como erro
        self.proc = subprocess.Popen([sys.executable, "-u", ENGINE], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=sys.stdout, text=True, bufsize=1, env=env)
        threading.Thread(target=self._read, args=(self.proc, self.events), daemon=True).start()
        log(f"motor iniciado (pid {self.proc.pid})")

    @staticmethod
    def _read(proc, events):
        for line in proc.stdout:
            try:
                events.put(json.loads(line))
            except ValueError:
                pass
        events.put(None)  # o motor saiu

    def stop(self, why=""):
        with self.lock:
            proc, self.proc = self.proc, None
        if proc is None:
            return
        if proc.poll() is None:
            log(f"encerrando o motor{': ' + why if why else ''}")
            try:
                proc.stdin.close()
            except OSError:
                pass
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()

    def kill(self):
        proc = self.proc
        if proc is not None and proc.poll() is None:
            proc.kill()

    def run(self, jid, src, out_dir, max_sec):
        """Manda um job ao motor e acompanha até o fim. Devolve o resultado ou levanta Failed."""
        self.start()
        proc, events = self.proc, self.events
        try:
            proc.stdin.write(json.dumps({"id": jid, "src": src, "out": out_dir, "maxDurationSec": max_sec}) + "\n")
            proc.stdin.flush()
        except OSError:
            self.stop()
            raise Failed("O separador reiniciou. Tentando de novo.")
        while True:
            try:
                ev = events.get(timeout=STALL_SEC)
            except queue.Empty:
                self.kill()
                self.stop()
                raise Failed("A separação travou.")
            if ev is None:
                code = proc.wait()
                self.stop()
                if cancelled(jid):
                    raise Cancelled()
                log(f"{jid}: o motor morreu (código {code})")
                if code in (-9, 137):
                    raise Failed("Memória insuficiente para separar esta música.")
                raise Failed("O separador parou no meio da música.")
            if ev.get("id") != jid:
                continue
            if ev["event"] == "progress":
                update(jid, progress=max(1, min(99, int(ev.get("value") or 0))))
            elif ev["event"] == "done":
                return ev
            elif ev["event"] == "error":
                raise Failed(str(ev.get("error") or "Falha na separação."), retryable=bool(ev.get("retryable")))


engine = Engine()


def process(jid, url, max_sec):
    base = os.path.join(WORK, jid)
    shutil.rmtree(base, ignore_errors=True)
    os.makedirs(base, exist_ok=True)
    src = os.path.join(base, "input")
    started = time.monotonic()
    try:
        fetch(jid, url, src)
        if cancelled(jid):
            raise Cancelled()
        result = engine.run(jid, src, os.path.join(base, "out"), max_sec)
        out_dir = os.path.join(base, "out")
        stems = [s for s in result.get("stems") or [] if STEM_RE.match(s) and os.path.exists(os.path.join(out_dir, f"{s}.mp3"))]
        if not stems:
            raise Failed("Nenhuma faixa foi gerada.")
        os.remove(src)
        if cancelled(jid):
            raise Cancelled()
        update(jid, state="done", progress=100, stems=stems, dir=out_dir, finished=time.time(),
               bpm=result.get("bpm") or 0, key=result.get("key") or "", durationSec=result.get("durationSec") or 0)
        log(f"{jid} pronto em {time.monotonic() - started:.0f}s: {', '.join(stems)}")
    except Cancelled:
        log(f"{jid} cancelado")
        shutil.rmtree(base, ignore_errors=True)
        with cv:
            jobs.pop(jid, None)
    except Failed as e:
        log(f"{jid} erro: {e}")
        shutil.rmtree(base, ignore_errors=True)
        update(jid, state="error", error=str(e), retryable=e.retryable, finished=time.time())
    except Exception as e:  # noqa: BLE001
        log(f"{jid} erro inesperado: {e!r}")
        shutil.rmtree(base, ignore_errors=True)
        update(jid, state="error", error="Falha na separação.", retryable=True, finished=time.time())


def worker():
    while True:
        with cv:
            while not pending:
                # sem fila: espera; se ninguém aparecer, desliga o motor para liberar a memória
                if not cv.wait(timeout=IDLE_EXIT_SEC if engine.alive() else None) and not pending:
                    break
            jid = pending.pop(0) if pending else None
            job = jobs.get(jid) if jid else None
            if job is not None:
                job.update(state="running", progress=1)
        if jid is None:
            engine.stop("sem músicas na fila")
            continue
        if job is None:
            continue  # cancelado enquanto esperava
        process(jid, job["url"], job["maxDurationSec"])


def janitor():
    """Apaga jobs prontos que ninguém veio buscar."""
    while True:
        time.sleep(300)
        now = time.time()
        with cv:
            old = [j for j, v in jobs.items() if v.get("finished") and now - v["finished"] > KEEP_DONE_SEC]
            for j in old:
                jobs.pop(j, None)
        for j in old:
            shutil.rmtree(os.path.join(WORK, j), ignore_errors=True)


def submit(jid, url, max_sec):
    with cv:
        cur = jobs.get(jid)
        if cur is None or cur["state"] == "error":
            jobs[jid] = {"state": "queued", "progress": 0, "error": "", "retryable": False, "stems": [], "bpm": 0,
                         "key": "", "durationSec": 0, "url": url, "maxDurationSec": max_sec}
            pending.append(jid)
            cv.notify_all()


def cancel(jid):
    with cv:
        job = jobs.get(jid)
        if job is None:
            return
        if job["state"] == "running":
            job["cancel"] = True  # o worker limpa quando o motor cair
            running = True
        else:
            running = False
            jobs.pop(jid, None)
            if jid in pending:
                pending.remove(jid)
    if running:
        engine.kill()
    else:
        shutil.rmtree(os.path.join(WORK, jid), ignore_errors=True)


class Handler(BaseHTTPRequestHandler):
    server_version = "esdras-separator/2.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        line = str(args[0]) if args else ""
        code = str(args[1]) if len(args) > 1 else ""
        # a API consulta o estado a cada poucos segundos: não polui o log com isso
        if code.startswith("2") and ("/health" in line or line.startswith(("GET /jobs/", "POST /jobs"))):
            return
        log(fmt % args)

    def _json(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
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
            with cv:
                active = sum(1 for v in jobs.values() if v["state"] in ("queued", "running"))
                busy = any(v["state"] == "running" for v in jobs.values())
            state = "busy" if busy else ("warm" if engine.alive() else "off")
            return self._json(200, {"ok": True, "model": MODEL, "active": active, "engine": state})
        if not self._auth():
            return
        if len(parts) == 2 and parts[0] == "jobs":
            v = view(parts[1])
            if v is None:
                return self._json(404, {"error": "job não encontrado"})
            return self._json(200, v)
        if len(parts) == 3 and parts[0] == "jobs":
            with cv:
                job = dict(jobs.get(parts[1]) or {})
            stem = parts[2]
            if job.get("state") != "done" or stem not in job.get("stems", []):
                return self._json(404, {"error": "faixa indisponível"})
            try:
                f = open(os.path.join(job["dir"], f"{stem}.mp3"), "rb")
            except OSError:
                return self._json(404, {"error": "faixa indisponível"})
            with f:
                self.send_response(200)
                self.send_header("Content-Type", "audio/mpeg")
                self.send_header("Content-Length", str(os.fstat(f.fileno()).st_size))
                self.end_headers()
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
            jid, url = str(body.get("id") or ""), str(body.get("url") or "")
            max_sec = max(10, min(MAX_DURATION, int(body.get("maxDurationSec") or MAX_DURATION)))
        except Exception:  # noqa: BLE001
            return self._json(400, {"error": "JSON inválido"})
        if not ID_RE.match(jid) or not url:
            return self._json(400, {"error": "id/url inválidos"})
        submit(jid, url, max_sec)
        self._json(200, view(jid) or {"id": jid, "state": "queued"})

    def do_DELETE(self):
        if not self._auth():
            return
        parts = self._parts()
        if len(parts) == 2 and parts[0] == "jobs":
            cancel(parts[1])
            return self._json(200, {"ok": True})
        self._json(404, {"error": "not found"})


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
    threading.Thread(target=janitor, daemon=True).start()
    threading.Thread(target=worker, daemon=True).start()
    log(f"ouvindo na porta {PORT} (modelo {MODEL}; o motor sobe quando chega a primeira música)")
    server = make_server(PORT, Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        engine.kill()


if __name__ == "__main__":
    main()
