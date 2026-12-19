import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { api, type Song } from '@/lib/api';
import { desktopBridge } from '@/lib/platform';
import { MacSeparator as Engine, Unsupported } from '@/lib/separator';

/** Depois de o servidor recusar (outro Mac está com ela, ou este já desistiu), espera antes de insistir. */
const RETRY_AFTER = 2 * 60_000;

/**
 * No app do Mac: separa na GPU, uma por vez, as músicas da conta que esperam separação — inclusive
 * as enviadas pelo celular. Sem uma GPU que dê conta, o servidor separa como sempre.
 */
export function MacSeparator() {
  const qc = useQueryClient();
  const songs = useQuery({ queryKey: ['songs'], queryFn: api.songs, refetchInterval: 10_000 });
  const latest = useRef<Song[]>([]);
  const skipUntil = useRef(new Map<string, number>());
  const running = useRef(false);
  const unsupported = useRef(false);

  useEffect(() => {
    latest.current = songs.data ?? [];
    if (running.current || unsupported.current) return;
    const next = () =>
      latest.current
        .filter((s) => s.status === 'processing' && s.originalUrl && (skipUntil.current.get(s.id) ?? 0) < Date.now())
        .sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!next()) return;

    const run = async () => {
      running.current = true;
      desktopBridge?.keepAwake?.(true);
      const engine = new Engine();
      try {
        for (let song = next(); song; song = next()) {
          const { id } = song;
          skipUntil.current.set(id, Date.now() + RETRY_AFTER);
          try {
            await engine.run(song);
          } catch (e) {
            if (e instanceof Unsupported) {
              unsupported.current = true;
              break;
            }
            // sem conexão: a próxima atualização da lista tenta de novo
            skipUntil.current.set(id, Date.now() + 15_000);
          }
          await qc.invalidateQueries({ queryKey: ['songs'] });
          void qc.invalidateQueries({ queryKey: ['song', id] });
        }
      } finally {
        engine.close();
        desktopBridge?.keepAwake?.(false);
        running.current = false;
      }
    };
    void run();
  }, [songs.data, qc]);

  return null;
}
