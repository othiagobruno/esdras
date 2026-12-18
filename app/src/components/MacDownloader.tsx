import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { api, type Song } from '@/lib/api';
import { desktopBridge } from '@/lib/platform';

const MAX_TRIES = 3;
const GAP = 3_000;

const waiting = (s: Song) => s.source === 'youtube' && !s.originalUrl && (s.status === 'downloading' || s.status === 'failed');

/**
 * No app do Mac: baixa pela conexão da pessoa, uma por vez, as músicas do YouTube que o servidor
 * ainda não tem — inclusive as importadas no celular com a mesma conta — e entrega o áudio à API.
 */
export function MacDownloader() {
  const qc = useQueryClient();
  // mesma consulta da biblioteca; a cada 30 s procura o que foi importado em outro aparelho
  const songs = useQuery({ queryKey: ['songs'], queryFn: api.songs, refetchInterval: 30_000 });
  const tries = useRef(new Map<string, number>());
  const latest = useRef<Song[]>([]);
  const running = useRef(false);

  useEffect(() => {
    const before = latest.current;
    latest.current = songs.data ?? [];
    // a pessoa pediu para tentar de novo: zera as tentativas
    for (const s of latest.current) {
      if (s.status === 'downloading' && before.some((b) => b.id === s.id && b.status === 'failed')) tries.current.delete(s.id);
    }
    if (running.current) return;

    const next = () =>
      latest.current
        .filter((s) => waiting(s) && (tries.current.get(s.id) ?? 0) < (s.status === 'failed' ? 1 : MAX_TRIES))
        // quem tentou menos vezes primeiro; depois, a ordem em que foram importadas
        .sort((a, b) => (tries.current.get(a.id) ?? 0) - (tries.current.get(b.id) ?? 0) || a.createdAt - b.createdAt)[0];

    const run = async () => {
      running.current = true;
      try {
        for (let song = next(); song; song = next()) {
          const { id, sourceId } = song;
          const n = (tries.current.get(id) ?? 0) + 1;
          tries.current.set(id, n);
          try {
            const r = await desktopBridge!.youtubeDownload!(sourceId);
            if (r.ok) {
              await api.deliverAudio(id, r.ext, r.data);
              tries.current.set(id, MAX_TRIES);
            } else if (r.permanent || n >= MAX_TRIES) {
              tries.current.set(id, MAX_TRIES);
              await api.audioFailed(id, r.message);
            }
          } catch {
            // rede ou música apagada no meio: conta como uma tentativa
          }
          await qc.invalidateQueries({ queryKey: ['songs'] });
          await new Promise((ok) => setTimeout(ok, GAP));
        }
      } finally {
        running.current = false;
      }
    };
    void run();
  }, [songs.data, qc]);

  return null;
}
