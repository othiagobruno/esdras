// Uma faixa: volta do espectrograma para o som, junta os blocos e grava o MP3 aos poucos.
import { addInverse, DECIMATE, RATE, SEG, triangle } from './dsp.mjs';
import { createMp3Encoder } from './mp3.mjs';

const weight = triangle(SEG);
let enc, parts, accL, accR, wsum, rest;

async function start(bitrate) {
  enc ??= await createMp3Encoder();
  enc.configure({ sampleRate: RATE, channels: 2, bitrate });
  parts = [];
  accL = new Float32Array(SEG);
  accR = new Float32Array(SEG);
  wsum = new Float32Array(SEG);
  rest = [];
}

function block({ freq, time, trim, len, ready, last, mean, std }) {
  const l = time.subarray(0, SEG), r = time.subarray(SEG, 2 * SEG);
  addInverse(freq, l, r);
  for (let i = 0; i < len; i++) {
    const w = weight[i];
    accL[i] += w * l[trim + i];
    accR[i] += w * r[trim + i];
    wsum[i] += w;
  }
  const outL = new Float32Array(ready), outR = new Float32Array(ready);
  const mono = new Float32Array(Math.floor((rest.length + ready) / DECIMATE));
  let sum = 0, count = 0, m = 0, check = 0;
  for (const v of rest) { sum += v; count++; }
  rest = [];
  for (let i = 0; i < ready; i++) {
    const a = (accL[i] / wsum[i]) * std + mean, b = (accR[i] / wsum[i]) * std + mean;
    outL[i] = Math.max(-1, Math.min(1, a));
    outR[i] = Math.max(-1, Math.min(1, b));
    const v = (a + b) / 2;
    check += v;
    sum += v;
    rest.push(v);
    if (++count === DECIMATE) { mono[m++] = sum / DECIMATE; sum = count = 0; rest = []; }
  }
  if (!Number.isFinite(check)) throw new Error('a GPU devolveu som inválido');
  parts.push(enc.encode([outL, outR]).slice());
  if (last) parts.push(enc.finalize().slice());
  else {
    for (const a of [accL, accR, wsum]) { a.copyWithin(0, ready); a.fill(0, SEG - ready); }
  }
  return mono;
}

let chain = Promise.resolve();
self.onmessage = ({ data: { port } }) => {
  port.onmessage = ({ data }) => handle(port, data);
};

function handle(port, data) {
  chain = chain.then(async () => {
    try {
      if (data.start) { await start(data.start); port.postMessage({ ok: true }); return; }
      const mono = block(data);
      if (!data.last) { port.postMessage({ mono }, [mono.buffer]); return; }
      const mp3 = new Uint8Array(await new Blob(parts).arrayBuffer());
      parts = [];
      port.postMessage({ mono, mp3 }, [mono.buffer, mp3.buffer]);
    } catch (e) {
      port.postMessage({ error: String(e?.message || e) });
    }
  });
}
