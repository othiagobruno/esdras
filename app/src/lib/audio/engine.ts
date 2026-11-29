import { createAudioPlayer, setAudioModeAsync, type AudioPlayer } from 'expo-audio';

/**
 * Motor multipista: um AudioPlayer do expo-audio por faixa, mantidos em sincronia.
 *
 * - Andamento: setPlaybackRate com correção de tom (o tom não muda).
 * - Tom: vem do servidor (faixas renderizadas); aqui só trocamos as fontes sem perder a posição.
 * - Loop A-B e correção de deriva rodam num "tick" a cada 100 ms.
 */

export interface TrackSource {
  name: string;
  uri: string;
}

export interface TrackMix {
  volume: number; // 0..1.5 (acima de 1 é limitado a 1 no player; usado no export)
  muted: boolean;
  solo: boolean;
}

export interface EngineState {
  ready: boolean;
  playing: boolean;
  position: number;
  duration: number;
  buffering: boolean;
}

type Listener = (s: EngineState) => void;

const DRIFT_TOLERANCE = 0.09; // segundos
const TICK_MS = 100;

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

function waitLoaded(player: AudioPlayer, timeoutMs = 30000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (player.isLoaded && player.duration > 0) return resolve();
    const started = Date.now();
    const iv = setInterval(() => {
      if (player.isLoaded && player.duration > 0) {
        clearInterval(iv);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(iv);
        reject(new Error('Tempo esgotado ao carregar o áudio.'));
      }
    }, 50);
  });
}

export class MultiTrackEngine {
  private players = new Map<string, AudioPlayer>();
  private mix = new Map<string, TrackMix>();
  private listeners = new Set<Listener>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private lastDriftCheck = 0;
  private disposed = false;

  private rate = 1;
  private loop: { enabled: boolean; a: number; b: number } = { enabled: false, a: 0, b: 0 };
  private state: EngineState = { ready: false, playing: false, position: 0, duration: 0, buffering: false };
  private seeking = false;

  subscribe(fn: Listener) {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }

  private emit(patch: Partial<EngineState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l(this.state));
  }

  getState() {
    return this.state;
  }

  /** Carrega (ou recarrega) as faixas. Mantém posição e estado de reprodução. */
  async load(sources: TrackSource[]) {
    await ensureAudioMode();
    const wasPlaying = this.state.playing;
    const resumeAt = this.state.position;
    if (wasPlaying) this.pauseAll();
    this.emit({ ready: false, playing: false });

    const names = new Set(sources.map((s) => s.name));
    for (const [name, p] of this.players) {
      if (!names.has(name)) {
        p.remove();
        this.players.delete(name);
      }
    }
    for (const src of sources) {
      const existing = this.players.get(src.name);
      if (existing) {
        existing.replace({ uri: src.uri });
      } else {
        const p = createAudioPlayer({ uri: src.uri }, { updateInterval: 250 });
        this.players.set(src.name, p);
      }
      if (!this.mix.has(src.name)) this.mix.set(src.name, { volume: 1, muted: false, solo: false });
    }
    await Promise.all([...this.players.values()].map((p) => waitLoaded(p)));
    if (this.disposed) return;

    const duration = Math.max(...[...this.players.values()].map((p) => p.duration || 0));
    for (const p of this.players.values()) {
      p.setPlaybackRate(this.rate, 'high');
      p.loop = false;
    }
    this.applyVolumes();
    this.emit({ ready: true, duration });
    if (resumeAt > 0) await this.seek(resumeAt);
    if (wasPlaying) this.play();
    this.startTick();
  }

  private master(): AudioPlayer | null {
    // a faixa mais longa é a referência de tempo
    let best: AudioPlayer | null = null;
    for (const p of this.players.values()) if (!best || p.duration > best.duration) best = p;
    return best;
  }

  play() {
    if (!this.state.ready) return;
    if (this.state.position >= this.state.duration - 0.05) {
      void this.seek(this.loop.enabled ? this.loop.a : 0).then(() => this.play());
      return;
    }
    for (const p of this.players.values()) p.play();
    this.emit({ playing: true });
    this.startTick();
  }

  private pauseAll() {
    for (const p of this.players.values()) p.pause();
  }

  pause() {
    this.pauseAll();
    const m = this.master();
    this.emit({ playing: false, position: m?.currentTime ?? this.state.position });
  }

  toggle() {
    if (this.state.playing) this.pause();
    else this.play();
  }

  async seek(seconds: number) {
    const t = Math.max(0, Math.min(seconds, Math.max(0, this.state.duration - 0.05)));
    this.seeking = true;
    const wasPlaying = this.state.playing;
    if (wasPlaying) this.pauseAll();
    try {
      await Promise.all([...this.players.values()].map((p) => p.seekTo(t, 0, 0)));
    } finally {
      this.seeking = false;
    }
    this.emit({ position: t });
    if (wasPlaying) for (const p of this.players.values()) p.play();
  }

  skip(delta: number) {
    void this.seek(this.currentTime() + delta);
  }

  currentTime() {
    return this.master()?.currentTime ?? this.state.position;
  }

  setRate(rate: number) {
    this.rate = rate;
    for (const p of this.players.values()) p.setPlaybackRate(rate, 'high');
  }

  setMix(name: string, patch: Partial<TrackMix>) {
    const cur = this.mix.get(name) ?? { volume: 1, muted: false, solo: false };
    this.mix.set(name, { ...cur, ...patch });
    this.applyVolumes();
  }

  setAllMix(all: Record<string, TrackMix>) {
    Object.entries(all).forEach(([k, v]) => this.mix.set(k, v));
    this.applyVolumes();
  }

  private applyVolumes() {
    const anySolo = [...this.mix.values()].some((m) => m.solo);
    for (const [name, p] of this.players) {
      const m = this.mix.get(name) ?? { volume: 1, muted: false, solo: false };
      const audible = anySolo ? m.solo && !m.muted : !m.muted;
      p.volume = audible ? Math.min(1, Math.max(0, m.volume)) : 0;
    }
  }

  setLoop(enabled: boolean, a: number, b: number) {
    this.loop = { enabled: enabled && b - a > 0.5, a, b };
    if (this.loop.enabled) {
      const t = this.currentTime();
      if (t < a || t > b) void this.seek(a);
    }
  }

  private startTick() {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => this.tick(), TICK_MS);
  }

  private tick() {
    if (this.disposed || !this.state.ready || this.seeking) return;
    const m = this.master();
    if (!m) return;
    const t = m.currentTime;
    const buffering = [...this.players.values()].some((p) => p.isBuffering);

    if (this.state.playing) {
      // loop A-B
      if (this.loop.enabled && t >= this.loop.b) {
        void this.seek(this.loop.a);
        return;
      }
      // fim da música
      if (!m.playing && t >= this.state.duration - 0.3) {
        this.pauseAll();
        this.emit({ playing: false, position: 0 });
        void this.seek(this.loop.enabled ? this.loop.a : 0);
        return;
      }
      // correção de deriva entre as faixas (a cada 1 s)
      const now = Date.now();
      if (now - this.lastDriftCheck > 1000 && !buffering) {
        this.lastDriftCheck = now;
        for (const p of this.players.values()) {
          if (p === m || p.duration < t) continue;
          if (Math.abs(p.currentTime - t) > DRIFT_TOLERANCE) void p.seekTo(t + 0.02, 0, 0);
        }
      }
    }
    if (Math.abs(t - this.state.position) >= 0.25 || buffering !== this.state.buffering) {
      this.emit({ position: t, buffering });
    }
  }

  dispose() {
    this.disposed = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    for (const p of this.players.values()) {
      try {
        p.pause();
        p.remove();
      } catch {
        // ignora
      }
    }
    this.players.clear();
    this.listeners.clear();
  }
}
