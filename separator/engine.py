"""Motor de separação do Esdras — processo filho do separator.py.

Carrega o Demucs uma vez e separa uma música por vez, lendo pedidos (uma linha JSON cada) da
entrada padrão e escrevendo eventos (também uma linha JSON cada) na saída padrão:

  pedido:  {"id", "src", "out", "maxDurationSec"}
  eventos: {"event": "ready", ...}
           {"event": "progress", "id", "value": 0-100}
           {"event": "done", "id", "stems": [...], "bpm", "key", "durationSec"}
           {"event": "error", "id", "error", "retryable"}

Por que não usar `python -m demucs`: ele carrega a música inteira na memória e guarda as 6 faixas
inteiras antes de gravar — uma música de 20 minutos passa de 3 GB. Aqui o áudio é decodificado
para um arquivo em disco e processado em blocos de ~8 s (os mesmos blocos, pesos e sobreposição
do Demucs: o resultado é o mesmo), e cada pedaço pronto vai direto para o MP3. A memória usada é
fixa — não depende do tamanho da música — e o número de threads respeita o limite de CPU do
contêiner, para não disputar o servidor com os outros serviços.
"""

import gc
import json
import math
import os
import subprocess
import sys
import time
import traceback
from concurrent.futures import ThreadPoolExecutor

MODEL = os.environ.get("DEMUCS_MODEL", "htdemucs_6s")
OVERLAP = float(os.environ.get("SEP_OVERLAP", "0.25"))
MP3_BITRATE = int(os.environ.get("MP3_BITRATE", "256"))
# Qualidade do algoritmo do LAME: 2 = mais lento, 7 = mais rápido. Em 256 kbps a diferença não é
# audível, e o 5 gasta menos da metade da CPU do 2.
MP3_QUALITY = int(os.environ.get("MP3_QUALITY", "5"))
ANALYZE = os.environ.get("SEP_ANALYZE", "1") != "0"
ANALYSIS_RATE = 11025


class JobError(Exception):
    def __init__(self, message, retryable=False):
        super().__init__(message)
        self.retryable = retryable


def cgroup_cpus():
    """Limite de CPU do contêiner (cgroup v2 ou v1), em núcleos; None se não houver."""
    try:
        quota, period = open("/sys/fs/cgroup/cpu.max").read().split()
        if quota != "max":
            return float(quota) / float(period)
    except (OSError, ValueError):
        pass
    try:
        quota = int(open("/sys/fs/cgroup/cpu/cpu.cfs_quota_us").read())
        period = int(open("/sys/fs/cgroup/cpu/cpu.cfs_period_us").read())
        if quota > 0 and period > 0:
            return quota / period
    except (OSError, ValueError):
        pass
    return None


def pick_threads():
    """Threads do PyTorch: SEP_THREADS, ou o limite de CPU do contêiner; sem limite, no máximo
    metade dos núcleos (e nunca mais de 4) — o servidor é compartilhado."""
    env = os.environ.get("SEP_THREADS", "").strip()
    if env.isdigit() and int(env) > 0:
        return int(env)
    try:
        cores = len(os.sched_getaffinity(0))
    except AttributeError:
        cores = os.cpu_count() or 1
    limit = cgroup_cpus()
    if limit:
        return max(1, min(cores, int(limit)))
    return max(1, min(4, cores // 2))


THREADS = pick_threads()
for _var in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ[_var] = str(THREADS)

import numpy as np  # noqa: E402
import torch  # noqa: E402
import torch.nn.functional as F  # noqa: E402

torch.set_num_threads(THREADS)
torch.set_num_interop_threads(1)
torch.set_grad_enabled(False)
torch.set_flush_denormal(True)
try:
    torch.backends.nnpack.set_flags(False)  # não é usado aqui e só gera um aviso em CPUs sem suporte
except Exception:  # noqa: BLE001
    pass


def decode(src, pcm_path, samplerate, channels, max_sec):
    """Decodifica a 1ª trilha de áudio para float32 cru em disco (nada fica na memória)."""
    cmd = [
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-threads", "1", "-y",
        "-i", src, "-map", "0:a:0", "-vn", "-sn", "-dn",
        "-ac", str(channels), "-ar", str(samplerate), "-t", str(max_sec + 2), "-f", "f32le", pcm_path,
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=900)
    except subprocess.TimeoutExpired:
        raise JobError("O áudio demorou demais para ser lido.", retryable=True)
    if p.returncode != 0:
        print(f"[motor] ffmpeg falhou: {p.stderr[-600:]}", file=sys.stderr, flush=True)
        raise JobError("Não foi possível ler o áudio deste arquivo.")


class PCM:
    """Áudio decodificado em disco (float32 intercalado), lido aos pedaços: só o trecho pedido
    passa pela memória."""

    def __init__(self, path, channels):
        self.fd = os.open(path, os.O_RDONLY)
        self.channels = channels
        self.frames = os.fstat(self.fd).st_size // (4 * channels)

    def read(self, start, stop):
        """Quadros [start, stop) como matriz (quadros, canais)."""
        size, offset = (stop - start) * 4 * self.channels, start * 4 * self.channels
        buf = bytearray()
        while len(buf) < size:
            part = os.pread(self.fd, size - len(buf), offset + len(buf))
            if not part:
                raise JobError("O áudio decodificado está incompleto.", retryable=True)
            buf += part
        return np.frombuffer(buf, dtype="<f4").reshape(-1, self.channels)

    def close(self):
        os.close(self.fd)


def mono_stats(raw):
    """Média e desvio padrão da mistura mono, em blocos (como o demucs.separate faz de uma vez)."""
    n, total, total_sq = 0, 0.0, 0.0
    for start in range(0, raw.frames, 1 << 20):
        mono = raw.read(start, min(raw.frames, start + (1 << 20))).mean(axis=1, dtype=np.float64)
        n += mono.size
        total += float(mono.sum())
        total_sq += float(np.square(mono).sum())
    mean = total / n
    var = max(total_sq - n * mean * mean, 0.0) / max(n - 1, 1)
    std = math.sqrt(var)
    return mean, (std if std > 1e-7 else 1.0)  # silêncio digital: não divide por zero


class Decimator:
    """Grava em disco uma versão mono em baixa taxa (para estimar tom e andamento depois)."""

    def __init__(self, path, factor):
        self.file = open(path, "wb")
        self.factor = factor
        self.rest = torch.empty(0)

    def push(self, mono):
        x = torch.cat([self.rest, mono]) if self.rest.numel() else mono
        n = x.numel() - x.numel() % self.factor
        if n:
            self.file.write(x[:n].view(-1, self.factor).mean(1).numpy().astype("<f4").tobytes())
        self.rest = x[n:].clone()

    def close(self):
        self.file.close()


def separate(job, model, emit):
    import lameenc
    from demucs.apply import BagOfModels, apply_model
    from demucs.utils import center_trim

    jid, src, out_dir = job["id"], job["src"], job["out"]
    max_sec = int(job.get("maxDurationSec") or 1320)
    os.makedirs(out_dir, exist_ok=True)

    def progress(value):
        emit(event="progress", id=jid, value=int(value))

    sub = model.models[0] if isinstance(model, BagOfModels) else model
    if isinstance(model, BagOfModels) and any(m.segment != sub.segment for m in model.models):
        raise JobError("modelo não suportado (segmentos diferentes)")
    samplerate, channels = model.samplerate, model.audio_channels
    sources = list(model.sources)

    progress(1)
    pcm_path = os.path.join(out_dir, "input.f32")
    t0 = time.monotonic()
    decode(src, pcm_path, samplerate, channels, max_sec)
    raw = PCM(pcm_path, channels)
    frames = raw.frames
    try:
        if frames < samplerate // 2:
            raise JobError("O áudio é curto demais ou está vazio.")
        if frames > max_sec * samplerate:
            limit = f"{max_sec // 60} minutos" if max_sec >= 120 else f"{max_sec} segundos"
            raise JobError(f"Música muito longa (máximo {limit}).")
        mean, std = mono_stats(raw)
    except BaseException:
        raw.close()
        os.remove(pcm_path)
        raise
    progress(2)

    # Mesmos blocos do demucs.apply.apply_model(split=True): janelas de `segment` segundos com
    # sobreposição, somadas com peso triangular.
    seg_len = int(samplerate * sub.segment)
    stride = int((1 - OVERLAP) * seg_len)
    weight = torch.cat([torch.arange(1, seg_len // 2 + 1), torch.arange(seg_len - seg_len // 2, 0, -1)])
    weight = weight / weight.max()
    offsets = range(0, frames, stride)

    encoders, files = [], []
    for name in sources:
        enc = lameenc.Encoder()
        enc.set_bit_rate(MP3_BITRATE)
        enc.set_in_sample_rate(samplerate)
        enc.set_channels(channels)
        enc.set_quality(MP3_QUALITY)
        enc.silence()
        encoders.append(enc)
        files.append(open(os.path.join(out_dir, f"{name}.mp3"), "wb"))

    factor = max(1, round(samplerate / ANALYSIS_RATE))
    drums = sources.index("drums") if "drums" in sources else -1
    harm = perc = None
    if ANALYZE:
        harm = Decimator(os.path.join(out_dir, "harm.f32"), factor)
        perc = Decimator(os.path.join(out_dir, "perc.f32"), factor)

    def encode(k, pcm):
        files[k].write(bytes(encoders[k].encode(pcm)))

    acc = torch.zeros(len(sources), channels, seg_len)  # soma ponderada ainda "aberta"
    wsum = torch.zeros(seg_len)
    # o LAME solta a trava do Python: as faixas são codificadas ao mesmo tempo, entre um bloco e outro
    pool = ThreadPoolExecutor(max(1, min(len(sources), THREADS)))
    try:
        for i, offset in enumerate(offsets):
            chunk_len = min(frames - offset, seg_len)
            valid = sub.valid_length(chunk_len) if hasattr(sub, "valid_length") else chunk_len
            # o bloco entra centrado em `valid` amostras, com contexto real onde existe
            start = offset - (valid - chunk_len) // 2
            end = start + valid
            lo, hi = max(0, start), min(frames, end)
            x = torch.from_numpy(np.ascontiguousarray(raw.read(lo, hi).T))
            x = (x - mean) / std
            x = F.pad(x, (lo - start, end - hi))
            out = apply_model(model, x[None], shifts=0, split=False, device="cpu")[0]
            out = center_trim(out, chunk_len)
            acc[..., :chunk_len] += weight[:chunk_len] * out
            wsum[:chunk_len] += weight[:chunk_len]
            del x, out

            # o que nenhum bloco seguinte alcança está pronto: normaliza, grava e desliza
            last = i == len(offsets) - 1
            ready = chunk_len if last else stride
            block = acc[..., :ready] / wsum[:ready]
            block = block * std + mean
            pcm = (block.clamp(-1, 1) * 32767).short().permute(0, 2, 1).contiguous().numpy()
            list(pool.map(encode, range(len(sources)), [pcm[k].tobytes() for k in range(len(sources))]))
            del pcm
            if ANALYZE:
                mix = block.sum(0)
                beat = block[drums] if drums >= 0 else mix
                perc.push(beat.mean(0))
                harm.push((mix - block[drums] if drums >= 0 else mix).mean(0))
            del block
            if not last:
                keep = seg_len - stride
                acc[..., :keep] = acc[..., stride:].clone()
                acc[..., keep:] = 0
                wsum[:keep] = wsum[stride:].clone()
                wsum[keep:] = 0
            progress(3 + 94 * (i + 1) / len(offsets))
        for k in range(len(sources)):
            files[k].write(bytes(encoders[k].flush()))
    finally:
        pool.shutdown(wait=True)
        for f in files:
            f.close()
        for d in (harm, perc):
            if d:
                d.close()
        raw.close()
        try:
            os.remove(pcm_path)
        except OSError:
            pass

    result = {"stems": sources, "durationSec": round(frames / samplerate, 2), "bpm": 0, "key": ""}
    if ANALYZE:
        progress(98)
        rate = samplerate / factor
        for field, fn, path in (("key", detect_key, harm.file.name), ("bpm", detect_bpm, perc.file.name)):
            try:
                result[field] = fn(path, rate)
            except Exception:  # noqa: BLE001 — a análise é um extra: nunca derruba a separação
                traceback.print_exc()
            try:
                os.remove(path)
            except OSError:
                pass
    took = time.monotonic() - t0
    print(f"[motor] {jid}: {frames / samplerate:.0f}s de áudio em {took:.0f}s "
          f"({frames / samplerate / max(took, 0.01):.2f}x tempo real, {THREADS} threads, "
          f"pico de memória {peak_memory_mb():.0f} MB) "
          f"tom={result['key'] or '?'} bpm={result['bpm'] or '?'}", file=sys.stderr, flush=True)
    return result


def peak_memory_mb():
    """Maior uso de memória deste processo até agora (o SO informa em KB no Linux e em bytes no macOS)."""
    import resource
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return peak / (1 << 20) if sys.platform == "darwin" else peak / 1024


# ---------- tom e andamento (estimativas; o usuário pode corrigir no app) ----------

# Perfis de Krumhansl-Kessler: o peso de cada grau da escala em tons maiores e menores.
MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
MAJOR_NAMES = ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
MINOR_NAMES = ["Cm", "C#m", "Dm", "Ebm", "Em", "Fm", "F#m", "Gm", "G#m", "Am", "Bbm", "Bm"]


def stft_chunks(x, n_fft, hop, frames_per_chunk):
    """Espectrogramas de magnitude em pedaços (iguais a um STFT único, sem guardar tudo)."""
    window = torch.hann_window(n_fft)
    step = frames_per_chunk * hop
    for start in range(0, len(x) - n_fft + 1, step):
        seg = torch.from_numpy(np.array(x[start:start + step + n_fft - hop]))
        if seg.numel() < n_fft:
            break
        yield torch.stft(seg, n_fft, hop, window=window, center=False, return_complex=True).abs()


def detect_key(path, rate):
    """Tom pela distribuição das notas (cromagrama) da música sem a bateria."""
    x = np.memmap(path, dtype="<f4", mode="r")
    n_fft, hop = 8192, 2048
    if len(x) < n_fft * 8:
        return ""
    freqs = np.arange(n_fft // 2 + 1) * rate / n_fft
    # só a região das notas fundamentais: acima disso sobram harmônicos, que enganam a conta
    sel = np.nonzero((freqs >= 80.0) & (freqs <= 1050.0))[0]
    midi = 69 + 12 * np.log2(freqs[sel] / 440.0)
    nearest = np.round(midi)
    fold = np.zeros((12, len(sel)), dtype=np.float32)
    # cada frequência conta para a nota mais próxima, menos quanto mais longe do centro dela
    fold[nearest.astype(int) % 12, np.arange(len(sel))] = np.cos((midi - nearest) * np.pi) ** 2
    fold = torch.from_numpy(fold)
    lo, hi = int(sel[0]), int(sel[-1]) + 1
    chroma = torch.zeros(12, dtype=torch.float64)
    for spec in stft_chunks(x, n_fft, hop, 128):
        band = spec[lo:hi]
        # só os picos do espectro (as notas que soam), acima de -40 dB do mais forte do quadro;
        # a raiz comprime o volume, para o baixo não abafar as outras notas do acorde
        peak = (band > spec[lo - 1:hi - 1]) & (band >= spec[lo + 1:hi + 1])
        peak &= band > 0.01 * band.amax(dim=0, keepdim=True).clamp_min(1e-9)
        chroma += (fold @ (band.sqrt() * peak)).sum(1).double()
    v = chroma.numpy()
    if not np.isfinite(v).all() or v.sum() <= 0:
        return ""
    best, name = -2.0, ""
    for tonic in range(12):
        for profile, names in ((MAJOR, MAJOR_NAMES), (MINOR, MINOR_NAMES)):
            r = float(np.corrcoef(v, np.roll(profile, tonic))[0, 1])
            if r > best:
                best, name = r, names[tonic]
    return name if best >= 0.4 else ""


def detect_bpm(path, rate):
    """Andamento pela periodicidade dos ataques (bateria, ou a música toda se não houver)."""
    x = np.memmap(path, dtype="<f4", mode="r")
    n_fft, hop = 512, 64
    fps = rate / hop
    if len(x) < rate * 10:
        return 0
    parts, prev = [], None
    for spec in stft_chunks(x, n_fft, hop, 4096):
        logmag = torch.log1p(1000.0 * spec)
        full = logmag if prev is None else torch.cat([prev[:, None], logmag], dim=1)
        parts.append(F.relu(full[:, 1:] - full[:, :-1]).sum(0))
        prev = logmag[:, -1].clone()
    env = torch.cat(parts).double().numpy()
    if env.size < fps * 8 or env.max() <= 0:
        return 0
    k = int(fps * 0.5) | 1
    env = np.maximum(env - np.convolve(env, np.ones(k) / k, mode="same"), 0.0)
    env -= env.mean()
    n = env.size
    size = 1 << (2 * n - 1).bit_length()
    ac = np.fft.irfft(np.abs(np.fft.rfft(env, size)) ** 2)[:n]
    if ac[0] <= 0:
        return 0
    ac /= ac[0]

    def at(lag):
        i = int(lag)
        return ac[i] + (ac[i + 1] - ac[i]) * (lag - i)

    best, bpm = -1e9, 0.0
    for cand in np.arange(60.0, 200.01, 0.25):
        lag = 60.0 * fps / cand
        if 4 * lag >= n - 2:
            continue
        # um andamento de verdade se repete: soma a batida com as 3 seguintes
        score = (at(lag) + at(2 * lag) + at(3 * lag) + at(4 * lag)) / 4
        score *= math.exp(-0.5 * math.log2(cand / 120.0) ** 2)  # preferência suave por ~120 BPM
        if score > best:
            best, bpm = score, cand
    return int(round(bpm)) if best > 0.01 else 0


def main():
    proto = os.fdopen(os.dup(1), "w", buffering=1)
    os.dup2(2, 1)  # qualquer print de biblioteca vai para o log, não para o protocolo
    sys.stdout = sys.stderr

    def emit(**event):
        proto.write(json.dumps(event, ensure_ascii=False) + "\n")
        proto.flush()

    try:
        # prioridade menor que a do servidor HTTP do contêiner: ele continua respondendo ao
        # /health e às consultas da API enquanto o motor usa toda a CPU permitida
        os.nice(int(os.environ.get("SEP_NICE", "5")))
    except (OSError, ValueError, AttributeError):
        pass
    t0 = time.monotonic()
    from demucs.pretrained import get_model
    model = get_model(MODEL)
    model.eval()
    print(f"[motor] modelo {MODEL} carregado em {time.monotonic() - t0:.1f}s · {THREADS} threads "
          f"· faixas: {', '.join(model.sources)}", file=sys.stderr, flush=True)
    emit(event="ready", threads=THREADS, model=MODEL, sources=list(model.sources))

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        job = json.loads(line)
        try:
            emit(event="done", id=job["id"], **separate(job, model, emit))
        except JobError as e:
            emit(event="error", id=job["id"], error=str(e), retryable=e.retryable)
        except MemoryError:
            emit(event="error", id=job["id"], error="Memória insuficiente para separar esta música.", retryable=True)
        except Exception:  # noqa: BLE001
            traceback.print_exc()
            emit(event="error", id=job["id"], error="Falha na separação.", retryable=True)
        gc.collect()


if __name__ == "__main__":
    main()
