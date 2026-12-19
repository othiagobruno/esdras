import { api, ApiError, type Song } from './api';

/**
 * Separação na GPU deste Mac. O motor fica em desktop/separator e é servido pelo próprio app; aqui
 * ficam a conversa com ele e com a API: pega a música, separa, envia as faixas e conclui. Se algo der
 * errado, devolve a música e o servidor separa; se o app fechar, o servidor assume quando o prazo vence.
 */
const RATE = 44100;
const STEMS = 6;
const RENEW_EVERY = 20_000;
const UPLOADS = 3;
const MAX_SEC = 20 * 60; // acima disso a memória fica grande demais: deixa com o servidor
const SEPARATION_SHARE = 70; // parte da barra que é a separação; o resto é o envio

/** Este Mac não consegue separar (sem GPU compatível ou lenta demais). */
export class Unsupported extends Error {}
/** A música não é mais deste Mac: foi apagada, ou o servidor assumiu. */
class Lost extends Error {}

type Result = { stems: Record<string, Uint8Array<ArrayBuffer>>; bpm: number; key: string; durationSec: number };
type Message = { progress: number } | { done: Result } | { error: string; unsupported: boolean };

export class MacSeparator {
  private main: Worker | null = null;
  private stems: Worker[] = [];
  private fail: (e: Error) => void = () => {};

  /** Separa uma música do começo ao fim. Resolve com false se ela ficou com o servidor. */
  async run(song: Song): Promise<boolean> {
    let claim;
    try {
      claim = await api.claimSeparation(song.id);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 409 || e.status === 404)) return false;
      throw e;
    }
    if (!claim.lease) return true; // o mesmo áudio já estava separado
    const { lease } = claim;
    const abort = new AbortController();
    let progress = 0;
    const renew = async () => {
      try {
        await api.renewSeparation(song.id, lease, Math.round(progress));
      } catch (e) {
        // sem internet por um instante não é motivo para largar
        if (e instanceof ApiError && (e.status === 409 || e.status === 404)) {
          const lost = new Lost(e.message);
          abort.abort(lost);
          this.fail(lost);
        }
      }
    };
    const timer = setInterval(renew, RENEW_EVERY);
    let shown = 0;
    const report = (p: number) => {
      progress = p;
      if (Date.now() - shown < 2000) return;
      shown = Date.now();
      void renew();
    };
    try {
      const [l, r] = await decode(claim.song.originalUrl, abort.signal);
      const out = await this.separate(l, r, (p) => report((p * SEPARATION_SHARE) / 100));
      const names = Object.keys(out.stems);
      let sent = 0;
      const send = async () => {
        for (let name = names.shift(); name; name = names.shift()) {
          await withRetry(() => api.uploadStem(song.id, lease, name, out.stems[name], abort.signal));
          report(SEPARATION_SHARE + (++sent * (99 - SEPARATION_SHARE)) / STEMS);
        }
      };
      await Promise.all(Array.from({ length: UPLOADS }, send));
      await withRetry(() => api.finishSeparation(song.id, lease, { bpm: out.bpm, key: out.key, durationSec: out.durationSec }));
      return true;
    } catch (e) {
      if (abort.signal.aborted || e instanceof Lost) return false;
      console.warn('separação no Mac:', e);
      await api.releaseSeparation(song.id, lease, e instanceof Unsupported).catch(() => {});
      if (e instanceof Unsupported) throw e;
      return false;
    } finally {
      clearInterval(timer);
    }
  }

  /** Solta a GPU e a memória. */
  close() {
    this.main?.terminate();
    this.stems.forEach((w) => w.terminate());
    this.main = null;
    this.stems = [];
  }

  private open(): Worker {
    if (this.main) return this.main;
    const make = (file: string) => {
      const w = new Worker(`/separator/${file}`, { type: 'module' });
      w.onerror = (e) => this.fail(new Error(e.message || `${file} não abriu`));
      return w;
    };
    const main = make('worker.mjs');
    const ports: MessagePort[] = [];
    for (let i = 0; i < STEMS; i++) {
      const { port1, port2 } = new MessageChannel();
      const w = make('stem-worker.mjs');
      w.postMessage({ port: port1 }, [port1]);
      this.stems.push(w);
      ports.push(port2);
    }
    main.postMessage({ ports }, ports);
    this.main = main;
    return main;
  }

  private separate(l: Float32Array<ArrayBuffer>, r: Float32Array<ArrayBuffer>, onProgress: (p: number) => void) {
    return new Promise<Result>((resolve, reject) => {
      this.fail = (e) => {
        this.close(); // para no meio: só encerrando os workers
        reject(e);
      };
      const worker = this.open();
      worker.onmessage = ({ data }: MessageEvent<Message>) => {
        if ('progress' in data) onProgress(data.progress);
        else if ('done' in data) resolve(data.done);
        else this.fail(data.unsupported ? new Unsupported(data.error) : new Error(data.error));
      };
      worker.postMessage({ l, r }, l === r ? [l.buffer] : [l.buffer, r.buffer]);
    }).finally(() => {
      this.fail = () => {};
    });
  }
}

/** Baixa e decodifica o áudio original em dois canais a 44,1 kHz. */
async function decode(url: string, signal: AbortSignal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`original: erro ${res.status}`);
  const audio = await new OfflineAudioContext(2, 1, RATE).decodeAudioData(await res.arrayBuffer());
  if (audio.duration > MAX_SEC) throw new Error('música longa demais para separar aqui');
  if (audio.numberOfChannels > 2) throw new Error('áudio com mais de dois canais');
  const l = audio.getChannelData(0).slice();
  return [l, audio.numberOfChannels > 1 ? audio.getChannelData(1).slice() : l.slice()] as const;
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await fn();
    } catch (e) {
      const final = (e instanceof ApiError && e.status >= 400 && e.status < 500) || (e instanceof DOMException && e.name === 'AbortError');
      if (final || n >= 4) throw e;
      await new Promise((ok) => setTimeout(ok, 1500 * n));
    }
  }
}
