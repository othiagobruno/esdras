// Junta em desktop/separator o que o separador do Mac precisa e não fica no git: o motor de GPU
// (ONNX Runtime Web), o codificador de MP3 (LAME) e o modelo gerado por scripts/export-model.py.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'separator');
const mod = (...p) => join(root, 'node_modules', ...p);

mkdirSync(out, { recursive: true });
copyFileSync(mod('onnxruntime-web/dist/ort.jspi.bundle.min.mjs'), join(out, 'ort.mjs'));
copyFileSync(mod('onnxruntime-web/dist/ort-wasm-simd-threaded.jspi.wasm'), join(out, 'ort-wasm-simd-threaded.jspi.wasm'));
const mp3 = readFileSync(mod('wasm-media-encoders/dist/esnext/index.mjs'), 'utf8');
if (/\bfrom\s*["']/.test(mp3)) throw new Error('o codificador de MP3 passou a depender de outro pacote');
writeFileSync(join(out, 'mp3.mjs'), mp3);

if (!existsSync(join(out, 'model.onnx'))) {
  const how = 'falta desktop/separator/model.onnx (veja scripts/export-model.py)';
  if (process.env.CI) throw new Error(how);
  console.warn(`> ${how}: o app vai deixar a separação com o servidor`);
}
