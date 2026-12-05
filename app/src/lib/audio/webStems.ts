import type { Stem } from '../api';

/**
 * Cache em memória das faixas na web / desktop.
 *
 * Cada faixa é baixada inteira e vira um blob: URL. Assim o player não depende de pedidos parciais
 * ao servidor no meio da música (seek, loop e troca de tom ficam exatos e sem "carregando…").
 * Guarda as últimas combinações música+tom usadas (a atual e as anteriores, para voltar rápido).
 */

interface Entry {
  urls: Record<string, string>;
  bytes: number;
}

const MAX_ENTRIES = 3;
const MAX_BYTES = 450 * 1024 * 1024;
const ATTEMPTS = 3;

const entries = new Map<string, Entry>(); // ordem de inserção = menos usado primeiro
const inflight = new Map<string, Promise<Record<string, string>>>();

function touch(key: string, e: Entry) {
  entries.delete(key);
  entries.set(key, e);
}

function evict(keep: string) {
  let total = [...entries.values()].reduce((n, e) => n + e.bytes, 0);
  for (const [key, e] of entries) {
    if (entries.size <= MAX_ENTRIES && total <= MAX_BYTES) break;
    if (key === keep) continue;
    Object.values(e.urls).forEach((u) => URL.revokeObjectURL(u));
    entries.delete(key);
    total -= e.bytes;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchBlob(url: string, onBytes: (loaded: number, total: number) => void): Promise<Blob> {
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const total = Number(res.headers.get('content-length') ?? 0);
      const type = res.headers.get('content-type') || 'audio/mpeg';
      if (!res.body) {
        const blob = await res.blob();
        onBytes(blob.size, blob.size);
        return blob;
      }
      const reader = res.body.getReader();
      const chunks: BlobPart[] = [];
      let loaded = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.byteLength;
        onBytes(loaded, total || loaded);
      }
      if (loaded < 1024) throw new Error('arquivo vazio');
      onBytes(loaded, loaded);
      return new Blob(chunks, { type });
    } catch (e) {
      lastErr = e;
      onBytes(0, 0);
      if (attempt < ATTEMPTS) await sleep(800 * attempt);
    }
  }
  console.warn('falha ao baixar faixa', lastErr);
  throw new Error('Não foi possível baixar as faixas. Verifique a conexão e tente de novo.');
}

/** Devolve stem -> blob: URL, baixando o que faltar (todas as faixas em paralelo). */
export function memoryStems(
  key: string,
  stems: Stem[],
  onProgress?: (fraction: number) => void
): Promise<Record<string, string>> {
  const cached = entries.get(key);
  if (cached && stems.every((s) => cached.urls[s.name])) {
    touch(key, cached);
    onProgress?.(1);
    return Promise.resolve(cached.urls);
  }
  const running = inflight.get(key);
  if (running) return running;

  const job = (async () => {
    const progress = new Map<string, { loaded: number; total: number }>();
    const report = () => {
      let loaded = 0;
      let total = 0;
      for (const s of stems) {
        const p = progress.get(s.name);
        // sem tamanho ainda: conta como ~8 MB para a barra não pular
        loaded += p?.loaded ?? 0;
        total += p && p.total > 0 ? p.total : 8 * 1024 * 1024;
      }
      onProgress?.(total > 0 ? Math.min(0.99, loaded / total) : 0);
    };
    const blobs = await Promise.all(
      stems.map((s) =>
        fetchBlob(s.url, (loaded, total) => {
          progress.set(s.name, { loaded, total });
          report();
        })
      )
    );
    const urls: Record<string, string> = {};
    let bytes = 0;
    stems.forEach((s, i) => {
      urls[s.name] = URL.createObjectURL(blobs[i]);
      bytes += blobs[i].size;
    });
    const old = entries.get(key);
    if (old) Object.values(old.urls).forEach((u) => URL.revokeObjectURL(u));
    entries.set(key, { urls, bytes });
    evict(key);
    onProgress?.(1);
    return urls;
  })();
  inflight.set(key, job);
  job.finally(() => inflight.delete(key)).catch(() => {});
  return job;
}

export function forgetMemoryStems(prefix: string) {
  for (const [key, e] of entries) {
    if (!key.startsWith(prefix)) continue;
    Object.values(e.urls).forEach((u) => URL.revokeObjectURL(u));
    entries.delete(key);
  }
}
