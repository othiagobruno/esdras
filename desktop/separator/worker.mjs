// Separador na GPU do Mac: o mesmo modelo do servidor (htdemucs_6s), com os mesmos blocos, pesos e
// sobreposição de separator/engine.py. A GPU roda o modelo (WebGPU); um worker por faixa faz o resto.
//
//   recebe: { ports }  um canal por faixa, na ordem de SOURCES (workers criados pela página)
//           { l, r }   Float32Array a 44,1 kHz
//   envia:  { progress } · { done: { stems: {nome: MP3}, bpm, key, durationSec } } · { error, unsupported }
import { DECIMATE, detectBpm, detectKey, BINS, FRAMES, RATE, SEG, spectrogram } from './dsp.mjs';

const SOURCES = ['drums', 'bass', 'other', 'vocals', 'guitar', 'piano'];
const STRIDE = Math.floor(0.75 * SEG);
const BITRATE = 256;
const MIN_SPEED = 2; // menos que 2x o tempo real: este Mac não compensa, o servidor assume

class Unsupported extends Error {}

let ort = null;
let session = null;
let stems = null;

async function load() {
  if (session) return;
  const adapter = await self.navigator.gpu?.requestAdapter();
  if (!adapter || adapter.info?.isFallbackAdapter) throw new Unsupported('sem GPU compatível');
  // importado aqui, e não no topo: o módulo inicia de forma assíncrona, e uma mensagem que chegasse
  // antes de o onmessage existir se perderia
  ort ??= await import('./ort.mjs');
  ort.env.wasm.numThreads = 1;
  try {
    session = await ort.InferenceSession.create(new URL('./model.onnx', import.meta.url).href, { executionProviders: ['webgpu'] });
  } catch (e) {
    throw new Unsupported(String(e?.message || e));
  }
}

/** Fala com o worker de uma faixa pelo canal que a página abriu; as respostas chegam em ordem. */
function connect(port) {
  const waiting = [];
  port.onmessage = ({ data }) => {
    const w = waiting.shift();
    if (data.error) w.reject(new Error(data.error));
    else w.resolve(data);
  };
  return (msg, transfer = []) =>
    new Promise((resolve, reject) => { waiting.push({ resolve, reject }); port.postMessage(msg, transfer); });
}

function monoStats(l, r) {
  let sum = 0, sq = 0;
  for (let i = 0; i < l.length; i++) { const m = (l[i] + r[i]) / 2; sum += m; sq += m * m; }
  const mean = sum / l.length;
  const std = Math.sqrt(Math.max(sq - l.length * mean * mean, 0) / Math.max(l.length - 1, 1));
  return [mean, std > 1e-7 ? std : 1];
}

async function separate(l, r) {
  await load();
  const frames = l.length;
  const [mean, std] = monoStats(l, r);
  await Promise.all(stems.map((s) => s({ start: BITRATE })));
  const chunks = Math.ceil(frames / STRIDE);
  const monoLen = Math.floor(frames / DECIMATE);
  const perc = new Float32Array(monoLen), harm = new Float32Array(monoLen);
  const at = SOURCES.map(() => 0);
  const mp3 = {};
  const inFlight = [];
  let measured = 0;

  for (let i = 0; i < chunks; i++) {
    const offset = i * STRIDE, len = Math.min(frames - offset, SEG), trim = (SEG - len) >> 1;
    const mix = new Float32Array(2 * SEG);
    const from = Math.max(0, offset - trim), to = Math.min(frames, offset - trim + SEG);
    for (let p = from, q = from - (offset - trim); p < to; p++, q++) {
      mix[q] = (l[p] - mean) / std;
      mix[SEG + q] = (r[p] - mean) / std;
    }
    const spec = spectrogram(mix.subarray(0, SEG), mix.subarray(SEG));
    const t0 = performance.now();
    const out = await session.run({
      mix: new ort.Tensor('float32', mix, [1, 2, SEG]),
      spec: new ort.Tensor('float32', spec, [1, 4, BINS, FRAMES]),
    });
    // o 1º bloco compila os programas da GPU; a média dos dois seguintes diz se vale a pena
    if (i === 1 || i === 2) measured += performance.now() - t0;
    if (i === 2 && (2 * STRIDE) / RATE / (measured / 1000) < MIN_SPEED) throw new Unsupported('GPU lenta demais');

    const last = i === chunks - 1, ready = last ? len : STRIDE;
    const f = out.freq.data, t = out.time.data, fs = 4 * BINS * FRAMES, ts = 2 * SEG;
    const step = Promise.all(stems.map(async (stem, k) => {
      const freq = f.slice(k * fs, (k + 1) * fs), time = t.slice(k * ts, (k + 1) * ts);
      const res = await stem({ freq, time, trim, len, ready, last, mean, std }, [freq.buffer, time.buffer]);
      const dst = SOURCES[k] === 'drums' ? perc : harm;
      for (let j = 0; j < res.mono.length; j++) dst[at[k] + j] += res.mono[j];
      at[k] += res.mono.length;
      if (res.mp3) mp3[SOURCES[k]] = res.mp3;
    }));
    step.catch(() => {}); // o erro é tratado no await abaixo
    inFlight.push(step);
    if (inFlight.length > 2) await inFlight.shift(); // não deixa a memória crescer se a GPU for mais rápida
    self.postMessage({ progress: Math.min(99, Math.round((100 * (i + 1)) / chunks)) });
  }
  await Promise.all(inFlight);
  const rate = RATE / DECIMATE;
  return { stems: mp3, key: detectKey(harm, rate), bpm: detectBpm(perc, rate), durationSec: Math.round((frames / RATE) * 100) / 100 };
}

self.onmessage = async ({ data }) => {
  if (data.ports) {
    stems = data.ports.map(connect);
    return;
  }
  try {
    const done = await separate(data.l, data.r);
    self.postMessage({ done }, Object.values(done.stems).map((b) => b.buffer));
  } catch (e) {
    self.postMessage({ error: String(e?.message || e), unsupported: e instanceof Unsupported });
  }
};
