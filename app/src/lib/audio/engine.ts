import { createAudioPlayer, setAudioModeAsync, type AudioPlayer } from 'expo-audio';

import { EngineCore, type Voice, type VoiceFactory } from './core';

export type { EngineState, TrackMix, TrackSource } from './core';

/**
 * Motor do celular: um AudioPlayer do expo-audio por faixa, tocando arquivos locais (cache).
 * Andamento com correção de tom ('high'); o tom vem do servidor (faixas renderizadas).
 * A versão web fica em engine.web.ts.
 */

const LOAD_TIMEOUT_MS = 30_000;

let audioModeSet = false;
async function ensureAudioMode() {
  if (audioModeSet) return;
  audioModeSet = true;
  try {
    await setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: 'doNotMix',
    });
  } catch {
    audioModeSet = false;
  }
}

function waitLoaded(player: AudioPlayer): Promise<void> {
  return new Promise((resolve, reject) => {
    if (player.isLoaded && player.duration > 0) return resolve();
    const started = Date.now();
    const iv = setInterval(() => {
      if (player.isLoaded && player.duration > 0) {
        clearInterval(iv);
        resolve();
      } else if (Date.now() - started > LOAD_TIMEOUT_MS) {
        clearInterval(iv);
        reject(new Error('Tempo esgotado ao abrir uma das faixas.'));
      }
    }, 40);
  });
}

class NativeVoice implements Voice {
  private rate = 1;

  constructor(private p: AudioPlayer) {}

  get duration() {
    return this.p.duration || 0;
  }

  currentTime() {
    return this.p.currentTime;
  }

  play() {
    this.p.play();
  }

  pause() {
    this.p.pause();
  }

  async seek(t: number) {
    // tolerância zero: posição exata (os arquivos são locais, o seek é rápido)
    await this.p.seekTo(t, 0, 0);
  }

  setRate(rate: number) {
    if (Math.abs(rate - this.rate) < 0.0005) return;
    this.rate = rate;
    this.p.setPlaybackRate(rate, 'high');
  }

  setVolume(v: number) {
    this.p.volume = Math.min(1, Math.max(0, v));
  }

  isReady() {
    return this.p.isLoaded && !this.p.isBuffering;
  }

  isPlaying() {
    return this.p.playing;
  }

  isEnded() {
    return !this.p.playing && this.p.duration > 0 && this.p.currentTime >= this.p.duration - 0.25;
  }

  dispose() {
    try {
      this.p.pause();
      this.p.remove();
    } catch {
      // ignora
    }
  }
}

async function createVoice(uri: string): Promise<Voice> {
  const p = createAudioPlayer({ uri }, { updateInterval: 250 });
  try {
    await waitLoaded(p);
  } catch (e) {
    p.remove();
    throw e;
  }
  p.loop = false;
  return new NativeVoice(p);
}

const factory: VoiceFactory = {
  prepare: ensureAudioMode,
  create: createVoice,
  // no aparelho, mexer na velocidade custa mais: só corrige diferenças maiores e com menos frequência
  sync: { soft: 0.04, hard: 0.3, intervalMs: 500, maxNudge: 0.03 },
};

export class MultiTrackEngine extends EngineCore {
  constructor() {
    super(factory);
  }
}
