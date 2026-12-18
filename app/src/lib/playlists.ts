import type { Song } from './api';

export interface Playlist {
  id: string;
  title: string;
  createdAt: number;
  /** na ordem original da playlist */
  songs: Song[];
}

export const isPending = (s: Song) => s.status === 'downloading' || s.status === 'processing' || s.status === 'uploaded';

/** Separa a biblioteca em playlists (a mais nova primeiro) e músicas avulsas. */
export function groupByPlaylist(songs: Song[]): { playlists: Playlist[]; loose: Song[] } {
  const map = new Map<string, Playlist & { pos: Map<string, number> }>();
  const loose: Song[] = [];
  for (const s of songs) {
    if (!s.playlists?.length) loose.push(s);
    for (const p of s.playlists ?? []) {
      let g = map.get(p.id);
      if (!g) map.set(p.id, (g = { id: p.id, title: p.title, createdAt: p.createdAt, songs: [], pos: new Map() }));
      g.songs.push(s);
      g.pos.set(s.id, p.pos);
    }
  }
  const playlists = [...map.values()]
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(({ pos, ...p }) => ({ ...p, songs: p.songs.sort((a, b) => pos.get(a.id)! - pos.get(b.id)!) }));
  return { playlists, loose };
}

export function playlistSummary(p: Playlist): string {
  const n = p.songs.length;
  const pending = p.songs.filter(isPending).length;
  const failed = p.songs.filter((s) => s.status === 'failed').length;
  return [`${n} ${n === 1 ? 'música' : 'músicas'}`, pending ? `${pending} em processamento` : '', failed ? `${failed} com falha` : '']
    .filter(Boolean)
    .join(' · ');
}
