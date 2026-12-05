import { EngineCore, type Voice, type VoiceFactory } from './core';

export type { EngineState, TrackMix, TrackSource } from './core';

/**
 * Motor da web / desktop (Electron): um HTMLAudioElement por faixa.
 *
 * As faixas chegam como blob: URLs (baixadas inteiras para a memória por `ensureStems`), então seek
 * e loop são exatos e instantâneos — não dependem de pedidos de "Range" ao servidor no meio da música.
 * `preservesPitch` mantém o tom ao mudar o andamento.
 */

type PitchAudio = HTMLAudioElement & {
  preservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
  mozPreservesPitch?: boolean;
};

const LOAD_TIMEOUT_MS = 45_000;
const SEEK_TIMEOUT_MS = 4_000;

class WebVoice implements Voice {
  private unlocking: Promise<void> | null = null;
  private unlocked = false;

  constructor(private el: PitchAudio) {}

  get duration() {
    const d = this.el.duration;
    return Number.isFinite(d) && d > 0 ? d : 0;
  }

  currentTime() {
    return this.el.currentTime;
  }

  unlock() {
    // Safari só deixa tocar áudio a partir de um gesto do usuário: um play mudo dentro do toque
    // libera o elemento para os plays seguintes (que acontecem depois do alinhamento).
    if (this.unlocked || this.unlocking) return;
    const el = this.el;
    el.muted = true;
    this.unlocking = el
      .play()
      .then(() => {
        el.pause();
        this.unlocked = true;
      })
      .catch(() => {})
      .finally(() => {
        el.muted = false;
        this.unlocking = null;
      });
  }

  async play() {
    if (this.unlocking) await this.unlocking;
    await this.el.play();
    this.unlocked = true;
  }

  pause() {
    this.el.pause();
  }

  seek(t: number): Promise<void> {
    const el = this.el;
    if (Math.abs(el.currentTime - t) < 0.002 && !el.seeking) return Promise.resolve();
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        el.removeEventListener('seeked', done);
        if (timer) clearTimeout(timer);
        resolve();
      };
      el.addEventListener('seeked', done);
      timer = setTimeout(done, SEEK_TIMEOUT_MS);
      el.currentTime = t;
    });
  }

  setRate(rate: number) {
    this.el.playbackRate = rate;
  }

  setVolume(v: number) {
    this.el.volume = Math.min(1, Math.max(0, v));
  }

  isReady() {
    return this.el.readyState >= 3; // HAVE_FUTURE_DATA
  }

  isPlaying() {
    return !this.el.paused;
  }

  isEnded() {
    return this.el.ended;
  }

  dispose() {
    const el = this.el;
    el.pause();
    el.removeAttribute('src');
    try {
      el.load();
    } catch {
      // ignora
    }
  }
}

function createVoice(uri: string): Promise<Voice> {
  return new Promise((resolve, reject) => {
    const el = new Audio() as PitchAudio;
    el.preload = 'auto';
    el.preservesPitch = true;
    el.webkitPreservesPitch = true;
    el.mozPreservesPitch = true;
    let settled = false;
    const cleanup = () => {
      el.removeEventListener('canplaythrough', check);
      el.removeEventListener('canplay', check);
      el.removeEventListener('loadedmetadata', check);
      el.removeEventListener('error', fail);
      clearTimeout(timer);
    };
    const check = () => {
      if (settled) return;
      if (el.readyState >= 3 && Number.isFinite(el.duration) && el.duration > 0) {
        settled = true;
        cleanup();
        resolve(new WebVoice(el));
      }
    };
    const fail = () => {
      if (settled) return;
      settled = true;
      cleanup();
      el.removeAttribute('src');
      reject(new Error('Não foi possível abrir uma das faixas.'));
    };
    const timer = setTimeout(fail, LOAD_TIMEOUT_MS);
    el.addEventListener('canplaythrough', check);
    el.addEventListener('canplay', check);
    el.addEventListener('loadedmetadata', check);
    el.addEventListener('error', fail);
    el.src = uri;
    el.load();
  });
}

const factory: VoiceFactory = {
  create: createVoice,
  // arquivos em memória: a deriva é pequena; corrige cedo e com suavidade
  sync: { soft: 0.02, hard: 0.25, intervalMs: 250, maxNudge: 0.04 },
};

export class MultiTrackEngine extends EngineCore {
  constructor() {
    super(factory);
  }
}
