// node --test desktop/test — a matemática do separador do Mac, sem GPU.
import assert from 'node:assert';
import test from 'node:test';

import { addInverse, detectBpm, detectKey, SEG, spectrogram, triangle } from '../separator/dsp.mjs';

test('espectrograma: ida e volta devolve o mesmo som, sem misturar os canais', () => {
  const l = Float32Array.from({ length: SEG }, (_, i) => 0.5 * Math.sin(i / 20) + 0.2 * Math.sin(i / 3));
  const r = Float32Array.from({ length: SEG }, (_, i) => 0.4 * Math.cos(i / 31));
  const a = new Float32Array(SEG), b = new Float32Array(SEG);
  addInverse(spectrogram(l, r), a, b);
  let err = 0;
  // as pontas do bloco não são reconstruídas por inteiro (no Demucs também não); os vizinhos cobrem
  for (let i = 4096; i < SEG - 4096; i++) err = Math.max(err, Math.abs(a[i] - l[i]), Math.abs(b[i] - r[i]));
  assert.ok(err < 1e-4, `erro ${err}`);
});

test('janela dos blocos: simétrica, com pico 1 e nunca zero', () => {
  const w = triangle(SEG);
  assert.equal(Math.max(w[SEG / 2 - 1], w[SEG / 2]), 1);
  assert.equal(w[0], w[SEG - 1]);
  assert.ok(w[0] > 0);
});

test('tom e andamento', () => {
  const rate = 11025, n = rate * 20;
  const chord = [261.63, 329.63, 392.0, 196.0, 293.66, 349.23, 440.0]; // dó maior
  const x = new Float32Array(n);
  chord.forEach((f, k) => { for (let i = 0; i < n; i++) x[i] += Math.sin((2 * Math.PI * f * i) / rate) / (k + 1); });
  assert.equal(detectKey(x, rate), 'C');
  const clicks = new Float32Array(n);
  for (let t = 0; t < 20; t += 0.6) for (let i = 0; i < 300; i++) clicks[Math.floor(t * rate) + i] = Math.sin(i) * Math.exp(-i / 60);
  assert.equal(detectBpm(clicks, rate), 100);
  assert.equal(detectKey(new Float32Array(n), rate), '');
  assert.equal(detectBpm(new Float32Array(n), rate), 0);
});
