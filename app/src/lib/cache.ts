import { Directory, File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

import type { Stem } from './api';

/**
 * Cache local das faixas (só no celular). Estrutura:
 *   Documents/songs/<songId>/<tom>/<stem>.mp3   (tom = "p0", "p2", "m3"...)
 * Na web/Mac as faixas tocam direto das URLs do servidor (o navegador faz o cache HTTP).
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
 * Na web devolve as próprias URLs remotas.
 */
export async function ensureStems(
  songId: string,
  semitones: number,
  stems: Stem[],
  onProgress?: (fraction: number) => void
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!canCache) {
    stems.forEach((s) => (out[s.name] = s.url));
    onProgress?.(1);
    return out;
  }
  const dir = new Directory(songDir(songId), toneDir(semitones));
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  const total = stems.length;
  let done = 0;
  for (const stem of stems) {
    const target = stemFile(songId, semitones, stem.name);
    if (!(target.exists && target.size > 0)) {
      const tmp = new File(dir, `${stem.name}.part`);
      if (tmp.exists) tmp.delete();
      await File.downloadFileAsync(stem.url, tmp, {
        idempotent: true,
        onProgress: ({ bytesWritten, totalBytes }) => {
          if (totalBytes > 0) onProgress?.((done + bytesWritten / totalBytes) / total);
        },
      });
      if (target.exists) target.delete();
      tmp.move(target);
    }
    done += 1;
    onProgress?.(done / total);
    out[stem.name] = target.uri;
  }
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
  if (!canCache) return;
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
