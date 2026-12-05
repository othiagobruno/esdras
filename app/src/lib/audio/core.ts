/**
 * Núcleo do motor multipista, comum à web e ao celular.
 *
 * Cada faixa é uma "voz" (um player de áudio). O núcleo cuida de:
 * - começar todas juntas: antes de tocar, alinha as vozes na mesma posição e dá play no mesmo instante;
 * - manter juntas: a cada poucos centésimos compara cada voz com a mestra; diferenças pequenas são
 *   corrigidas acelerando/freando a voz de leve (sem salto audível); grandes, com um seek;
 * - seek, loop A-B e fim da música de forma exata (as operações de transporte rodam em fila,
 *   uma de cada vez, e seeks seguidos se juntam no último);
 * - travamentos: se alguma voz fica sem dados, pausa todas e retoma alinhado quando voltarem;
 * - troca de tom sem parar a música: as vozes novas são preparadas enquanto as antigas tocam.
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

/** Um player de uma faixa. */
export interface Voice {
  readonly duration: number;
  currentTime(): number;
  /** Começa a tocar; rejeita se o sistema não deixar (ex.: autoplay bloqueado no navegador). */
  play(): Promise<void> | void;
  pause(): void;
  /** Posiciona exatamente em t (resolve quando o player terminou o seek). */
  seek(t: number): Promise<void>;
  setRate(rate: number): void;
  setVolume(v: number): void;
  /** Tem dados para tocar agora. */
  isReady(): boolean;
  isPlaying(): boolean;
  isEnded(): boolean;
  /** Chamado de dentro do toque do usuário (navegadores exigem um gesto para liberar o som). */
  unlock?(): void;
  dispose(): void;
}

export interface VoiceFactory {
  prepare?(): Promise<void>;
  /** Cria a voz e só resolve quando ela estiver carregada (duração conhecida). */
  create(uri: string): Promise<Voice>;
  sync: {
    /** diferença (s) a partir da qual a voz é acelerada/freada de leve */
    soft: number;
    /** diferença (s) a partir da qual a voz é reposicionada com seek */
    hard: number;
    /** intervalo (ms) entre as verificações de sincronia */
    intervalMs: number;
    /** correção máxima de velocidade (0.04 = ±4%) */
    maxNudge: number;
  };
}

type Listener = (s: EngineState) => void;

const TICK_MS = 40;
/** depois de dar play, ignora "sem dados"/"parado" por este tempo (os players demoram a engrenar) */
const START_GRACE_MS = 900;
/** quanto tempo uma voz precisa ficar sem dados para contar como travamento */
const STALL_MS = 300;
const DEFAULT_MIX: TrackMix = { volume: 1, muted: false, solo: false };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** O motor que está tocando agora: só uma música toca por vez no app inteiro. */
let onAir: EngineCore | null = null;

export class EngineCore {
  private voices = new Map<string, Voice>();
  private master: Voice | null = null;
  private mix = new Map<string, TrackMix>();
  private listeners = new Set<Listener>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  private rate = 1;
  private loop = { enabled: false, a: 0, b: 0 };
  private state: EngineState = { ready: false, playing: false, position: 0, duration: 0, buffering: false };

  // fila de operações de transporte (seek, play, troca de faixas)
  private queue: Promise<void> = Promise.resolve();
  private running = 0;
  private pendingSeek: number | null = null;
  private loadSeq = 0;

  private startedAt = 0;
  private lastSync = 0;
  private stallSince = 0;
  private stalledAt: number | null = null;
  private idleSince = 0;
  private nudged = new Set<Voice>();

  constructor(private factory: VoiceFactory) {}

  // ------------------------------------------------------------ estado

  subscribe(fn: Listener) {
    this.listeners.add(fn);
    fn(this.state);
    return () => {
      this.listeners.delete(fn);
    };
  }

  getState() {
    return this.state;
  }

  private emit(patch: Partial<EngineState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l(this.state));
  }

  /** Posição atual (da voz mestra quando tocando). */
  currentTime() {
    if (this.state.playing && this.master && this.running === 0 && this.stalledAt === null) {
      return this.master.currentTime();
    }
    return this.pendingSeek ?? this.state.position;
  }

  // ------------------------------------------------------------ fila

  private exclusive(fn: () => Promise<void>): Promise<void> {
    const run = this.queue.then(async () => {
      if (this.disposed) return;
      this.running++;
      try {
        await fn();
      } finally {
        this.running--;
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  // ------------------------------------------------------------ carga

  /**
   * Carrega as faixas. Se já havia faixas tocando (troca de tom), as novas são preparadas em
   * paralelo e entram no lugar das antigas na mesma posição, mantendo o play.
   */
  async load(sources: TrackSource[]) {
    const seq = ++this.loadSeq;
    await this.factory.prepare?.();
    if (this.voices.size === 0) this.emit({ ready: false });

    const settled = await Promise.allSettled(sources.map((s) => this.factory.create(s.uri)));
    const fresh = new Map<string, Voice>();
    let failure: unknown = null;
    settled.forEach((r, i) => {
      if (r.status === 'fulfilled') fresh.set(sources[i].name, r.value);
      else failure = failure ?? r.reason;
    });
    if (failure || this.disposed || seq !== this.loadSeq) {
      fresh.forEach((v) => v.dispose());
      if (failure && seq === this.loadSeq && !this.disposed) throw failure;
      return;
    }

    for (const s of sources) if (!this.mix.has(s.name)) this.mix.set(s.name, { ...DEFAULT_MIX });

    await this.exclusive(async () => {
      if (seq !== this.loadSeq) {
        fresh.forEach((v) => v.dispose());
        return;
      }
      const old = [...this.voices.values()];
      // para as antigas e guarda a posição exata
      const at = this.master && this.state.ready ? this.master.currentTime() : this.state.position;
      old.forEach((v) => v.pause());

      let master: Voice | null = null;
      for (const v of fresh.values()) if (!master || v.duration > master.duration) master = v;
      const duration = master?.duration ?? 0;
      this.voices = fresh;
      this.master = master;
      this.nudged.clear();
      fresh.forEach((v) => v.setRate(this.rate));
      this.applyVolumes();

      let target = clamp(at, 0, Math.max(0, duration - 0.05));
      if (this.loop.enabled && (target < this.loop.a || target >= this.loop.b)) target = this.loop.a;
      await this.seekVoices(target);
      old.forEach((v) => v.dispose());
      this.emit({ ready: true, duration, position: target, buffering: false });
      if (this.state.playing) await this.startAll();
    });
    this.startTick();
  }

  // ------------------------------------------------------------ transporte

  play() {
    if (!this.state.ready || this.state.playing) return;
    // outra música tocando (outra tela ainda aberta): pausa aquela antes
    if (onAir && onAir !== this) onAir.pause();
    onAir = this;
    // dentro do toque do usuário: libera o áudio no navegador
    this.voices.forEach((v) => v.unlock?.());
    this.emit({ playing: true });
    void this.exclusive(async () => {
      if (!this.state.playing) return;
      let t = this.pendingSeek ?? this.state.position;
      this.pendingSeek = null;
      if (t >= this.state.duration - 0.1) t = this.loop.enabled ? this.loop.a : 0;
      if (this.loop.enabled && (t < this.loop.a || t >= this.loop.b)) t = this.loop.a;
      await this.seekVoices(t);
      this.emit({ position: t });
      if (this.state.playing) await this.startAll();
    });
  }

  /** Para a música que estiver tocando em outro motor (ao abrir outra música). */
  stopOthers() {
    if (onAir && onAir !== this) onAir.pause();
  }

  pause() {
    if (!this.state.playing) return;
    const t = this.currentTime();
    this.voices.forEach((v) => v.pause());
    this.stalledAt = null;
    this.emit({ playing: false, position: t, buffering: false });
  }

  toggle() {
    if (this.state.playing) this.pause();
    else this.play();
  }

  seek(seconds: number): Promise<void> {
    const max = Math.max(0, this.state.duration - 0.05);
    const t = clamp(seconds, 0, max);
    this.pendingSeek = t;
    this.emit({ position: t });
    return this.exclusive(async () => {
      if (this.pendingSeek === null) return; // outro seek mais novo já foi atendido
      const target = this.pendingSeek;
      this.pendingSeek = null;
      this.voices.forEach((v) => v.pause());
      this.stalledAt = null;
      await this.seekVoices(target);
      this.emit({ position: target, buffering: false });
      if (this.state.playing) await this.startAll();
    });
  }

  skip(delta: number) {
    void this.seek(this.currentTime() + delta);
  }

  setRate(rate: number) {
    this.rate = rate;
    this.nudged.clear();
    this.voices.forEach((v) => v.setRate(rate));
  }

  setLoop(enabled: boolean, a: number, b: number) {
    this.loop = { enabled: enabled && b - a > 0.5, a, b };
    if (this.loop.enabled) {
      const t = this.currentTime();
      if (t < a || t >= b) void this.seek(a);
    }
  }

  // ------------------------------------------------------------ mixer

  setMix(name: string, patch: Partial<TrackMix>) {
    const cur = this.mix.get(name) ?? DEFAULT_MIX;
    this.mix.set(name, { ...cur, ...patch });
    this.applyVolumes();
  }

  setAllMix(all: Record<string, TrackMix>) {
    Object.entries(all).forEach(([k, v]) => this.mix.set(k, v));
    this.applyVolumes();
  }

  private applyVolumes() {
    const anySolo = [...this.mix.entries()].some(([name, m]) => m.solo && this.voices.has(name));
    for (const [name, v] of this.voices) {
      const m = this.mix.get(name) ?? DEFAULT_MIX;
      const audible = anySolo ? m.solo && !m.muted : !m.muted;
      v.setVolume(audible ? clamp(m.volume, 0, 1) : 0);
    }
  }

  // ------------------------------------------------------------ internos

  private async seekVoices(t: number) {
    await Promise.all([...this.voices.values()].map((v) => v.seek(Math.min(t, Math.max(0, v.duration - 0.02)))));
    this.nudged.forEach((v) => v.setRate(this.rate));
    this.nudged.clear();
  }

  /** Dá play em todas no mesmo instante (as vozes já estão alinhadas). */
  private async startAll() {
    const voices = [...this.voices.values()];
    this.startedAt = Date.now();
    this.stallSince = 0;
    this.idleSince = 0;
    const results = await Promise.allSettled(voices.map((v) => Promise.resolve().then(() => v.play())));
    if (results.some((r) => r.status === 'rejected')) {
      // o sistema não deixou tocar (autoplay bloqueado, sessão de áudio ocupada...)
      voices.forEach((v) => v.pause());
      this.emit({ playing: false });
    }
  }

  private startTick() {
    if (this.timer || this.disposed) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  private tick() {
    if (this.disposed || !this.state.ready || this.running > 0 || !this.master) return;
    const m = this.master;
    const now = Date.now();
    const voices = [...this.voices.values()];

    if (!this.state.playing) {
      return;
    }

    // travamento: alguma voz sem dados -> pausa todas e retoma alinhado
    const inGrace = now - this.startedAt < START_GRACE_MS;
    const starving = voices.some((v) => !v.isReady());
    if (this.stalledAt !== null) {
      if (!starving) {
        const at = this.stalledAt;
        this.stalledAt = null;
        this.emit({ buffering: false });
        void this.exclusive(async () => {
          await this.seekVoices(at);
          if (this.state.playing) await this.startAll();
        });
      }
      return;
    }
    if (starving && !inGrace) {
      if (!this.stallSince) this.stallSince = now;
      if (now - this.stallSince >= STALL_MS) {
        this.stalledAt = m.currentTime();
        voices.forEach((v) => v.pause());
        this.emit({ buffering: true, position: this.stalledAt });
        return;
      }
    } else {
      this.stallSince = 0;
    }

    const t = m.currentTime();

    // fim da música (ou do loop)
    const atEnd = m.isEnded() || t >= this.state.duration - 0.06;
    if (this.loop.enabled && (t >= this.loop.b || atEnd)) {
      void this.seek(this.loop.a);
      return;
    }
    if (atEnd) {
      voices.forEach((v) => v.pause());
      this.emit({ playing: false, position: 0 });
      void this.seek(0);
      return;
    }

    // pausado por fora (ligação, fone desconectado, tecla de mídia): acompanha
    if (!inGrace && !starving && !voices.some((v) => v.isPlaying())) {
      if (!this.idleSince) this.idleSince = now;
      if (now - this.idleSince > 600) {
        this.emit({ playing: false, position: t });
        return;
      }
    } else {
      this.idleSince = 0;
    }

    // sincronia
    const { soft, hard, intervalMs, maxNudge } = this.factory.sync;
    if (now - this.lastSync >= intervalMs && !inGrace) {
      this.lastSync = now;
      const ref = m.currentTime();
      for (const v of voices) {
        if (v === m || !v.isPlaying() || v.duration < ref) continue;
        const d = v.currentTime() - ref; // > 0: voz adiantada
        const abs = Math.abs(d);
        if (abs >= hard) {
          void v.seek(ref + 0.01);
          if (this.nudged.delete(v)) v.setRate(this.rate);
        } else if (abs >= soft) {
          const adj = clamp(d * 1.5, -maxNudge, maxNudge);
          v.setRate(this.rate * (1 - adj));
          this.nudged.add(v);
        } else if (this.nudged.has(v) && abs < soft / 2) {
          v.setRate(this.rate);
          this.nudged.delete(v);
        }
      }
    }

    if (Math.abs(t - this.state.position) >= 0.1) this.emit({ position: t });
  }

  dispose() {
    this.disposed = true;
    if (onAir === this) onAir = null;
    this.loadSeq++;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.voices.forEach((v) => {
      try {
        v.pause();
        v.dispose();
      } catch {
        // ignora
      }
    });
    this.voices.clear();
    this.master = null;
    this.listeners.clear();
  }
}
