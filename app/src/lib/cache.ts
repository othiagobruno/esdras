import { Directory, File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

import type { Stem } from './api';
import { forgetMemoryStems, memoryStems } from './audio/webStems';

/**
 * Cache local das faixas. No celular fica em disco:
 *   Documents/songs/<songId>/<tom>/<stem>.mp3   (tom = "p0", "p2", "m3"...)
 * Na web/Mac as faixas são baixadas inteiras para a memória (blob: URLs), para o player
 * não depender da rede no meio da música.
 */
export const canCache = Platform.OS !== 'web';

function toneDir(semitones: number) {
  return semitones === 0 ? 'p0' : semitones > 0 ? `p${semitones}` : `m${-semitones}`;
}

function songsRoot() {
  return new Directory(Paths.document, 'songs');
}

function songDir(songId: string) {
  return new Directory(songsRoot(), songId);
}

function stemFile(songId: string, semitones: number, stem: string) {
  return new File(songDir(songId), toneDir(semitones), `${stem}.mp3`);
}

export function cachedStemUri(songId: string, semitones: number, stem: string): string | null {
  if (!canCache) return null;
  const f = stemFile(songId, semitones, stem);
  return f.exists && f.size > 0 ? f.uri : null;
}

export function areStemsCached(songId: string, semitones: number, stems: Stem[]) {
  return canCache && stems.length > 0 && stems.every((s) => cachedStemUri(songId, semitones, s.name));
}

/**
 * Garante que as faixas estejam disponíveis localmente e devolve stem -> uri.
 * No celular baixa para o disco (até 3 ao mesmo tempo); na web, para a memória.
 */
export async function ensureStems(
  songId: string,
  semitones: number,
  stems: Stem[],
  onProgress?: (fraction: number) => void
): Promise<Record<string, string>> {
  if (!canCache) return memoryStems(`${songId}:${toneDir(semitones)}`, stems, onProgress);

  const out: Record<string, string> = {};
  const dir = new Directory(songDir(songId), toneDir(semitones));
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  const total = stems.length;
  const partial = new Map<string, number>(); // fração baixada de cada faixa
  const report = () => {
    let sum = 0;
    partial.forEach((v) => (sum += v));
    onProgress?.(Math.min(1, sum / total));
  };

  const downloadOne = async (stem: Stem) => {
    const target = stemFile(songId, semitones, stem.name);
    if (!(target.exists && target.size > 0)) {
      const tmp = new File(dir, `${stem.name}.part`);
      let lastErr: unknown = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          if (tmp.exists) tmp.delete();
          await File.downloadFileAsync(stem.url, tmp, {
            idempotent: true,
            onProgress: ({ bytesWritten, totalBytes }) => {
              if (totalBytes > 0) {
                partial.set(stem.name, Math.min(0.99, bytesWritten / totalBytes));
                report();
              }
            },
          });
          if (!tmp.exists || tmp.size < 1024) throw new Error('arquivo vazio');
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          partial.set(stem.name, 0);
          await new Promise((r) => setTimeout(r, 800 * attempt));
        }
      }
      if (lastErr) {
        if (tmp.exists) tmp.delete();
        throw new Error('Não foi possível baixar as faixas. Verifique a conexão e tente de novo.');
      }
      if (target.exists) target.delete();
      tmp.move(target);
    }
    partial.set(stem.name, 1);
    report();
    out[stem.name] = target.uri;
  };

  const queue = [...stems];
  const worker = async () => {
    for (let s = queue.shift(); s; s = queue.shift()) await downloadOne(s);
  };
  await Promise.all([worker(), worker(), worker()]);
  return out;
}

/** Baixa um arquivo único (ex.: mix exportado) para o cache e devolve a uri local. */
export async function downloadToCache(url: string, filename: string): Promise<string> {
  if (!canCache) return url;
  const dir = new Directory(Paths.cache, 'exports');
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  const target = new File(dir, filename);
  if (target.exists) target.delete();
  const f = await File.downloadFileAsync(url, target, { idempotent: true });
  return f.uri;
}

export function deleteSongCache(songId: string) {
  if (!canCache) {
    forgetMemoryStems(`${songId}:`);
    return;
  }
  try {
    const dir = songDir(songId);
    if (dir.exists) dir.delete();
  } catch {
    // ignora
  }
}

export function clearAllCache() {
  if (!canCache) return;
  try {
    const root = songsRoot();
    if (root.exists) root.delete();
  } catch {
    // ignora
  }
}

export function cacheSizeBytes(): number {
  if (!canCache) return 0;
  const root = songsRoot();
  if (!root.exists) return 0;
  let total = 0;
  const walk = (d: Directory) => {
    for (const item of d.list()) {
      if (item instanceof Directory) walk(item);
      else total += item.size ?? 0;
    }
  };
  walk(root);
  return total;
}
