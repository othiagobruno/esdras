// Matemática do separador no Mac: STFT/iSTFT iguais às do Demucs e as estimativas de tom e
// andamento iguais às do servidor (separator/engine.py). Sem dependências: roda em workers e no Node.

export const RATE = 44100;
export const SEG = 343980; // 7,8 s: o bloco do htdemucs_6s
export const NFFT = 4096;
export const HOP = 1024;
export const BINS = 2048;
export const FRAMES = 336;
export const DECIMATE = 4;

export class FFT {
  constructor(n) {
    this.n = n;
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = Math.sin((2 * Math.PI * i) / n);
    }
    const bits = Math.log2(n);
    this.rev = new Uint32Array(n);
    for (let i = 1; i < n; i++) this.rev[i] = (this.rev[i >> 1] >> 1) | ((i & 1) << (bits - 1));
  }

  /** FFT direta no lugar. A inversa (sem dividir por n) é a mesma com re e im trocados. */
  run(re, im) {
    const { n, rev, cos, sin } = this;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let k = 0, w = 0; k < half; k++, w += step) {
        const c = cos[w], s = -sin[w];
        for (let a = k; a < n; a += size) {
          const b = a + half;
          const tr = re[b] * c - im[b] * s;
          const ti = re[b] * s + im[b] * c;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  }
}

export function hann(n) {
  return Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n));
}

const fft = new FFT(NFFT);
const win = hann(NFFT);
const re = new Float64Array(NFFT);
const im = new Float64Array(NFFT);
const SCALE = 1 / Math.sqrt(NFFT);

/** Espectrograma de um bloco estéreo: [L real, L imag, R real, R imag] × BINS × FRAMES. */
export function spectrogram(l, r) {
  const out = new Float32Array(4 * BINS * FRAMES);
  const plane = BINS * FRAMES;
  for (let t = 0; t < FRAMES; t++) {
    const start = t * HOP - 1536;
    for (let i = 0; i < NFFT; i++) {
      let p = start + i;
      if (p < 0) p = -p;
      else if (p >= SEG) p = 2 * SEG - 2 - p; // borda espelhada
      re[i] = l[p] * win[i];
      im[i] = r[p] * win[i];
    }
    fft.run(re, im); // os dois canais numa FFT só: L na parte real, R na imaginária
    for (let k = 0; k < BINS; k++) {
      const m = (NFFT - k) & (NFFT - 1);
      const at = k * FRAMES + t;
      out[at] = (re[k] + re[m]) * 0.5 * SCALE;
      out[plane + at] = (im[k] - im[m]) * 0.5 * SCALE;
      out[2 * plane + at] = (im[k] + im[m]) * 0.5 * SCALE;
      out[3 * plane + at] = (re[m] - re[k]) * 0.5 * SCALE;
    }
  }
  return out;
}

/** Volta do espectrograma para o som, SOMANDO em l e r (que já trazem o ramo do tempo). */
export function addInverse(spec, l, r) {
  const plane = BINS * FRAMES;
  const scale = SCALE / 1.5; // 1,5 = soma das janelas² com passo de 1/4
  for (let t = 0; t < FRAMES; t++) {
    re.fill(0);
    im.fill(0);
    re[0] = spec[t];
    im[0] = spec[2 * plane + t];
    for (let k = 1; k < BINS; k++) {
      const at = k * FRAMES + t;
      const a = spec[at], b = spec[plane + at], c = spec[2 * plane + at], d = spec[3 * plane + at];
      re[k] = a - d; im[k] = b + c;
      re[NFFT - k] = a + d; im[NFFT - k] = c - b;
    }
    fft.run(im, re);
    const start = t * HOP - 1536;
    for (let i = Math.max(0, -start), end = Math.min(NFFT, SEG - start); i < end; i++) {
      const w = win[i] * scale;
      l[start + i] += re[i] * w;
      r[start + i] += im[i] * w;
    }
  }
}

/** Janela triangular com que os blocos vizinhos se misturam. */
export function triangle(n) {
  const half = n >> 1;
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) w[i] = (i < half ? i + 1 : n - i) / (n - half);
  return w;
}

// ---------- tom e andamento (estimativas; o usuário pode corrigir no app) ----------

const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const MAJOR_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const MINOR_NAMES = ['Cm', 'C#m', 'Dm', 'Ebm', 'Em', 'Fm', 'F#m', 'Gm', 'G#m', 'Am', 'Bbm', 'Bm'];

/** Chama fn(magnitudes, quadro) para cada janela de x. */
function eachFrame(x, n, hop, fn) {
  const f = new FFT(n), w = hann(n), a = new Float64Array(n), b = new Float64Array(n), mag = new Float64Array(n / 2 + 1);
  for (let t = 0; t * hop + n <= x.length; t++) {
    for (let i = 0; i < n; i++) { a[i] = x[t * hop + i] * w[i]; b[i] = 0; }
    f.run(a, b);
    for (let k = 0; k <= n / 2; k++) mag[k] = Math.hypot(a[k], b[k]);
    fn(mag, t);
  }
}

function correlation(a, b) {
  const ma = a.reduce((x, y) => x + y) / a.length, mb = b.reduce((x, y) => x + y) / b.length;
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { ab += (a[i] - ma) * (b[i] - mb); aa += (a[i] - ma) ** 2; bb += (b[i] - mb) ** 2; }
  return ab / Math.sqrt(aa * bb);
}

export function detectKey(x, rate) {
  const n = 8192;
  if (x.length < n * 8) return '';
  const bins = [];
  for (let k = 0; k <= n / 2; k++) {
    const f = (k * rate) / n;
    if (f < 80 || f > 1050) continue;
    const midi = 69 + 12 * Math.log2(f / 440), near = Math.round(midi);
    bins.push({ k, note: ((near % 12) + 12) % 12, w: Math.cos((midi - near) * Math.PI) ** 2 });
  }
  const chroma = new Array(12).fill(0);
  eachFrame(x, n, 2048, (m) => {
    let top = 1e-9;
    for (const b of bins) top = Math.max(top, m[b.k]);
    for (const b of bins) if (m[b.k] > m[b.k - 1] && m[b.k] >= m[b.k + 1] && m[b.k] > 0.01 * top) chroma[b.note] += b.w * Math.sqrt(m[b.k]);
  });
  if (!(chroma.reduce((a, b) => a + b) > 0)) return '';
  let best = -2, name = '';
  for (let tonic = 0; tonic < 12; tonic++) {
    for (const [profile, names] of [[MAJOR, MAJOR_NAMES], [MINOR, MINOR_NAMES]]) {
      const r = correlation(chroma, profile.map((_, i) => profile[(i - tonic + 12) % 12]));
      if (r > best) { best = r; name = names[tonic]; }
    }
  }
  return best >= 0.4 ? name : '';
}

export function detectBpm(x, rate) {
  const hop = 64, fps = rate / hop;
  if (x.length < rate * 10) return 0;
  const raw = [];
  let prev = null;
  eachFrame(x, 512, hop, (m) => {
    const cur = new Float64Array(m.length);
    let up = 0;
    for (let k = 0; k < m.length; k++) {
      cur[k] = Math.log1p(1000 * m[k]);
      if (prev && cur[k] > prev[k]) up += cur[k] - prev[k];
    }
    if (prev) raw.push(up);
    prev = cur;
  });
  const n = raw.length;
  if (n < fps * 8 || !raw.some((v) => v > 0)) return 0;
  // tira a média local: sobram os ataques
  const half = (Math.floor(fps * 0.5) | 1) >> 1, width = 2 * half + 1;
  const sums = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) sums[i + 1] = sums[i] + raw[i];
  const env = raw.map((v, i) => Math.max(v - (sums[Math.min(n, i + half + 1)] - sums[Math.max(0, i - half)]) / width, 0));
  const mean = env.reduce((a, b) => a + b) / n;
  const size = 2 ** Math.ceil(Math.log2(2 * n));
  const f = new FFT(size), a = new Float64Array(size), b = new Float64Array(size);
  for (let i = 0; i < n; i++) a[i] = env[i] - mean;
  f.run(a, b);
  for (let i = 0; i < size; i++) { a[i] = a[i] * a[i] + b[i] * b[i]; b[i] = 0; }
  f.run(a, b);
  if (!(a[0] > 0)) return 0;
  const at = (lag) => { const i = Math.floor(lag); return (a[i] + (a[i + 1] - a[i]) * (lag - i)) / a[0]; };
  let best = -1e9, bpm = 0;
  for (let cand = 60; cand <= 200; cand += 0.25) {
    const lag = (60 * fps) / cand;
    if (4 * lag >= n - 2) continue;
    const score = ((at(lag) + at(2 * lag) + at(3 * lag) + at(4 * lag)) / 4) * Math.exp(-0.5 * Math.log2(cand / 120) ** 2);
    if (score > best) { best = score; bpm = cand; }
  }
  return best > 0.01 ? Math.round(bpm) : 0;
}
