import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useRef, useState } from 'react';

import { api, errorMessage, type Song, type Stem } from '@/lib/api';
import { MultiTrackEngine, type EngineState, type TrackMix } from '@/lib/audio/engine';
import { ensureStems } from '@/lib/cache';
import { STEM_ORDER } from '@/lib/stems';

export interface MixerSettings {
  rate: number;
  semitones: number;
  tracks: Record<string, TrackMix>;
  loop: { enabled: boolean; a: number; b: number };
}

const settingsKey = (id: string) => `esdras.mixer.${id}`;

function defaultSettings(song: Song): MixerSettings {
  const tracks: Record<string, TrackMix> = {};
  song.stems.forEach((s) => (tracks[s.name] = { volume: 1, muted: false, solo: false }));
  return { rate: 1, semitones: 0, tracks, loop: { enabled: false, a: 0, b: 0 } };
}

function sortStems(stems: Stem[]) {
  return [...stems].sort((a, b) => STEM_ORDER.indexOf(a.name as never) - STEM_ORDER.indexOf(b.name as never));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type LoadPhase =
  | { kind: 'idle' }
  | { kind: 'downloading'; progress: number; label: string }
  | { kind: 'rendering'; label: string }
  | { kind: 'error'; message: string };

export function useMixer(song: Song) {
  const engineRef = useRef<MultiTrackEngine | null>(null);
  const [engineState, setEngineState] = useState<EngineState>({
    ready: false, playing: false, position: 0, duration: song.durationSec || 0, buffering: false,
  });
  const [settings, setSettings] = useState<MixerSettings>(() => defaultSettings(song));
  const [phase, setPhase] = useState<LoadPhase>({ kind: 'downloading', progress: 0, label: 'Baixando faixas…' });
  // tom que está tocando de fato (pode diferir do escolhido enquanto renderiza)
  const [activeSemitones, setActiveSemitones] = useState(0);
  const loadToken = useRef(0);
  const settingsLoaded = useRef(false);

  // cria o motor
  useEffect(() => {
    const engine = new MultiTrackEngine();
    // abriu outra música: a anterior (se ainda estiver aberta por trás) para de tocar
    engine.stopOthers();
    engineRef.current = engine;
    const unsub = engine.subscribe(setEngineState);
    return () => {
      unsub();
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  /** Obtém as faixas do tom pedido (renderiza no servidor se preciso) e carrega no motor. */
  const loadTone = useCallback(
    async (semitones: number) => {
      const token = ++loadToken.current;
      const engine = engineRef.current;
      if (!engine) return;
      try {
        let stems = sortStems(song.stems);
        if (semitones !== 0) {
          setPhase({ kind: 'rendering', label: `Mudando o tom (${semitones > 0 ? '+' : ''}${semitones})…` });
          let render = await api.requestPitch(song.id, semitones);
          const started = Date.now();
          while (render.status === 'processing') {
            if (token !== loadToken.current) return;
            if (Date.now() - started > 10 * 60 * 1000) throw new Error('A mudança de tom demorou demais.');
            await sleep(2500);
            render = await api.pitch(song.id, semitones);
          }
          if (render.status === 'failed') throw new Error(render.error || 'Falha ao mudar o tom.');
          stems = sortStems(render.stems ?? []);
        }
        if (token !== loadToken.current) return;
        setPhase({ kind: 'downloading', progress: 0, label: semitones === 0 ? 'Baixando faixas…' : 'Baixando faixas no novo tom…' });
        const uris = await ensureStems(song.id, semitones, stems, (p) => {
          if (token === loadToken.current) setPhase({ kind: 'downloading', progress: p, label: 'Baixando faixas…' });
        });
        if (token !== loadToken.current) return;
        await engine.load(stems.map((s) => ({ name: s.name, uri: uris[s.name] })));
        setActiveSemitones(semitones);
        setPhase({ kind: 'idle' });
      } catch (e) {
        if (token === loadToken.current) setPhase({ kind: 'error', message: errorMessage(e) });
      }
    },
    [song.id, song.stems]
  );

  // carrega configurações salvas e as faixas
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let s = defaultSettings(song);
      try {
        const raw = await AsyncStorage.getItem(settingsKey(song.id));
        if (raw) {
          const saved = JSON.parse(raw) as MixerSettings;
          s = { ...s, ...saved, tracks: { ...s.tracks, ...saved.tracks } };
        }
      } catch {
        // configurações corrompidas: usa o padrão
      }
      if (cancelled) return;
      settingsLoaded.current = true;
      setSettings(s);
      const engine = engineRef.current;
      engine?.setAllMix(s.tracks);
      engine?.setRate(s.rate);
      await loadTone(s.semitones);
      engine?.setLoop(s.loop.enabled, s.loop.a, s.loop.b);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [song.id]);

  // salva configurações (com pequeno atraso)
  useEffect(() => {
    if (!settingsLoaded.current) return;
    const t = setTimeout(() => {
      AsyncStorage.setItem(settingsKey(song.id), JSON.stringify(settings)).catch(() => {});
    }, 400);
    return () => clearTimeout(t);
  }, [settings, song.id]);

  const engine = () => engineRef.current;

  const actions = {
    toggle: () => engine()?.toggle(),
    seek: (t: number) => engine()?.seek(t),
    skip: (d: number) => engine()?.skip(d),
    setRate(rate: number) {
      const r = Math.round(rate * 100) / 100;
      engine()?.setRate(r);
      setSettings((s) => ({ ...s, rate: r }));
    },
    setSemitones(n: number) {
      const v = Math.max(-12, Math.min(12, n));
      setSettings((s) => ({ ...s, semitones: v }));
      void loadTone(v);
    },
    retryLoad() {
      void loadTone(settings.semitones);
    },
    setTrack(name: string, patch: Partial<TrackMix>) {
      engine()?.setMix(name, patch);
      setSettings((s) => ({ ...s, tracks: { ...s.tracks, [name]: { ...s.tracks[name], ...patch } } }));
    },
    soloOnly(name: string) {
      setSettings((s) => {
        const tracks: Record<string, TrackMix> = {};
        Object.entries(s.tracks).forEach(([k, v]) => (tracks[k] = { ...v, solo: k === name ? !v.solo : v.solo }));
        engine()?.setAllMix(tracks);
        return { ...s, tracks };
      });
    },
    /** Liga só uma faixa ou tira só ela (modo "play-along"). */
    preset(kind: 'all' | 'without' | 'only', name?: string) {
      setSettings((s) => {
        const tracks: Record<string, TrackMix> = {};
        Object.entries(s.tracks).forEach(([k, v]) => {
          if (kind === 'all') tracks[k] = { ...v, muted: false, solo: false };
          else if (kind === 'without') tracks[k] = { ...v, solo: false, muted: k === name };
          else tracks[k] = { ...v, muted: false, solo: k === name };
        });
        engine()?.setAllMix(tracks);
        return { ...s, tracks };
      });
    },
    setLoopPoint(point: 'a' | 'b') {
      const t = engine()?.currentTime() ?? 0;
      setSettings((s) => {
        const loop = { ...s.loop, [point]: t };
        if (loop.b <= loop.a) {
          if (point === 'a') loop.b = Math.min(engineState.duration, t + 8);
          else loop.a = Math.max(0, t - 8);
        }
        loop.enabled = true;
        engine()?.setLoop(true, loop.a, loop.b);
        return { ...s, loop };
      });
    },
    toggleLoop() {
      setSettings((s) => {
        const loop = { ...s.loop, enabled: !s.loop.enabled && s.loop.b > s.loop.a };
        engine()?.setLoop(loop.enabled, loop.a, loop.b);
        return { ...s, loop };
      });
    },
    clearLoop() {
      engine()?.setLoop(false, 0, 0);
      setSettings((s) => ({ ...s, loop: { enabled: false, a: 0, b: 0 } }));
    },
    reset() {
      const d = defaultSettings(song);
      engine()?.setAllMix(d.tracks);
      engine()?.setRate(1);
      engine()?.setLoop(false, 0, 0);
      setSettings(d);
      if (activeSemitones !== 0) void loadTone(0);
    },
  };

  return { state: engineState, settings, phase, activeSemitones, actions };
}
