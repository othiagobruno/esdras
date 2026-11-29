import Ionicons from '@expo/vector-icons/Ionicons';
import Slider from '@react-native-community/slider';
import { useQueryClient } from '@tanstack/react-query';
import { useKeepAwake } from 'expo-keep-awake';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C, R, S, tabular } from '@/constants/theme';
import { useMixer } from '@/hooks/useMixer';
import { api, errorMessage, type Song } from '@/lib/api';
import type { TrackMix } from '@/lib/audio/engine';
import { cachedStemUri } from '@/lib/cache';
import { notify } from '@/lib/dialog';
import { KEYS, formatSemitones, formatTime, keyNamePt, transposeKey } from '@/lib/music';
import { shareAudio } from '@/lib/share';
import { useDesktop } from '@/lib/platform';
import { STEM_ORDER, stemMeta } from '@/lib/stems';

import { Glass } from '../glass';
import { Artwork } from '../SongCard';
import { Button, IconButton, ListRow, Pill, ProgressBar, Sheet, T } from '../ui';
import { StemRow } from './StemRow';

function KeepAwake() {
  useKeepAwake();
  return null;
}

type SheetKind = 'tone' | 'speed' | 'loop' | 'export' | null;
const SPEEDS = [0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5];

export function Mixer({ song, header }: { song: Song; header?: ReactNode }) {
  const qc = useQueryClient();
  const insets = useSafeAreaInsets();
  const desktop = useDesktop();
  const { state, settings, phase, activeSemitones, actions } = useMixer(song);
  const [scrub, setScrub] = useState<number | null>(null);
  // tom escolhido nos botões +/− e ainda não aplicado (null = usa o das configurações)
  const [draftTone, setDraftTone] = useState<number | null>(null);
  const [sheet, setSheet] = useState<SheetKind>(null);
  const [exporting, setExporting] = useState(false);
  const toneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // callback estável para as faixas não re-renderizarem a cada atualização da posição
  const actionsRef = useRef(actions);
  useLayoutEffect(() => {
    actionsRef.current = actions;
  });
  const onTrack = useCallback((name: string, patch: Partial<TrackMix>) => actionsRef.current.setTrack(name, patch), []);

  const pendingTone = draftTone ?? settings.semitones;

  // atalhos de teclado no Mac/web: espaço toca/pausa, ←/→ pulam 10 s
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const a = actionsRef.current;
      if (e.code === 'Space') {
        e.preventDefault();
        a.toggle();
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        a.skip(-10);
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        a.skip(10);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // espera o usuário parar de tocar no +/− antes de renderizar o novo tom
  const changeTone = (delta: number) => {
    const next = Math.max(-12, Math.min(12, pendingTone + delta));
    setDraftTone(next);
    if (toneTimer.current) clearTimeout(toneTimer.current);
    toneTimer.current = setTimeout(() => {
      actions.setSemitones(next);
      setDraftTone(null);
    }, 700);
  };

  const tracks = settings.tracks;
  const anySolo = Object.values(tracks).some((t) => t.solo);
  const stems = [...song.stems].sort((a, b) => STEM_ORDER.indexOf(a.name as never) - STEM_ORDER.indexOf(b.name as never));
  const position = scrub ?? state.position;
  const busy = phase.kind === 'downloading' || phase.kind === 'rendering';
  const { loop } = settings;
  const hasLoop = loop.b > loop.a;

  // qual predefinição corresponde ao mixer atual
  const list = Object.entries(tracks);
  const muted = list.filter(([, t]) => t.muted).map(([k]) => k);
  const solos = list.filter(([, t]) => t.solo).map(([k]) => k);
  const preset = !muted.length && !solos.length ? 'all' : !solos.length && muted.length === 1 ? `without:${muted[0]}` : !muted.length && solos.length === 1 && solos[0] === 'vocals' ? 'only:vocals' : '';

  const setKey = async (key: string) => {
    try {
      const updated = await api.updateSong(song.id, { key });
      qc.setQueryData(['song', song.id], updated);
      qc.invalidateQueries({ queryKey: ['songs'] });
    } catch (e) {
      notify('Não foi possível salvar o tom', errorMessage(e));
    }
  };

  const exportMix = async () => {
    setExporting(true);
    try {
      const volumes: Record<string, number> = {};
      Object.entries(tracks).forEach(([name, t]) => {
        volumes[name] = (anySolo ? t.solo && !t.muted : !t.muted) ? t.volume : 0;
      });
      let render = await api.requestMix(song.id, { semitones: activeSemitones, tempo: settings.rate, volumes });
      const started = Date.now();
      while (render.status === 'processing') {
        if (Date.now() - started > 10 * 60_000) throw new Error('A exportação demorou demais.');
        await new Promise((r) => setTimeout(r, 2500));
        render = await api.mix(song.id, render.param);
      }
      if (render.status === 'failed' || !render.url) throw new Error(render.error || 'Falha ao exportar.');
      const suffix = [
        activeSemitones ? `tom ${activeSemitones > 0 ? '+' : ''}${activeSemitones}` : '',
        settings.rate !== 1 ? `${Math.round(settings.rate * 100)}%` : '',
      ]
        .filter(Boolean)
        .join(' ');
      setSheet(null);
      await shareAudio({ url: render.url, filename: `${song.title} (mix${suffix ? ' ' + suffix : ''})` });
    } catch (e) {
      notify('Não foi possível exportar', errorMessage(e));
    } finally {
      setExporting(false);
    }
  };

  const shareStem = async (name: string) => {
    const stem = song.stems.find((s) => s.name === name);
    if (!stem) return;
    try {
      await shareAudio({
        localUri: cachedStemUri(song.id, 0, name),
        url: stem.url,
        filename: `${song.title} - ${stemMeta(name).label}`,
      });
    } catch (e) {
      notify('Não foi possível compartilhar', errorMessage(e));
    }
  };

  const shownKey = song.key ? transposeKey(song.key, pendingTone) : '';
  const toneLabel = pendingTone > 0 ? `+${pendingTone}` : `${pendingTone}`;

  const phaseEl = (
    phase.kind !== 'idle' && (
      <View style={styles.phase}>
        {phase.kind === 'error' ? (
          <>
            <Ionicons name="alert-circle" size={18} color={C.danger} />
            <T variant="small" style={{ flex: 1, color: C.text }} numberOfLines={2}>
              {phase.message}
            </T>
            <Button title="Tentar" small variant="secondary" onPress={actions.retryLoad} />
          </>
        ) : (
          <>
            <ActivityIndicator color={C.text} size="small" />
            <View style={{ flex: 1, gap: 5 }}>
              <T variant="small" numberOfLines={1}>
                {phase.label}
                {phase.kind === 'downloading' && phase.progress > 0 ? ` ${Math.round(phase.progress * 100)}%` : ''}
              </T>
              {phase.kind === 'downloading' && <ProgressBar value={phase.progress} height={3} color={C.text} />}
            </View>
          </>
        )}
      </View>
    )
  );
  const scrubEl = (
    <View>
      <Slider
        style={{ height: 28, marginHorizontal: -4 }}
        minimumValue={0}
        maximumValue={Math.max(1, state.duration)}
        value={position}
        onValueChange={setScrub}
        onSlidingComplete={(v) => {
          setScrub(null);
          void actions.seek(v);
        }}
        minimumTrackTintColor={C.text}
        maximumTrackTintColor="rgba(255,255,255,0.18)"
        thumbTintColor="#FFFFFF"
        disabled={!state.ready}
        accessibilityLabel="Posição da música"
      />
      {loop.enabled && state.duration > 0 && (
        <View style={styles.loopTrack} pointerEvents="none">
          <View
            style={[
              styles.loopBar,
              { left: `${(loop.a / state.duration) * 100}%`, width: `${((loop.b - loop.a) / state.duration) * 100}%` },
            ]}
          />
        </View>
      )}
      <View style={styles.timeRow}>
        <T variant="small" style={[styles.time, tabular]}>
          {formatTime(position)}
        </T>
        {state.buffering && <T variant="small" style={styles.time}>carregando…</T>}
        <T variant="small" style={[styles.time, tabular]}>
          -{formatTime(Math.max(0, state.duration - position))}
        </T>
      </View>
    </View>
  );
  const playEl = (
    <Pressable
      onPress={actions.toggle}
      disabled={!state.ready}
      accessibilityRole="button"
      accessibilityLabel={state.playing ? 'Pausar' : 'Tocar'}
      style={({ pressed }) => [styles.play, desktop && styles.playSmall, { opacity: !state.ready ? 0.4 : 1, transform: [{ scale: pressed ? 0.93 : 1 }] }]}>
      <Ionicons name={state.playing ? 'pause' : 'play'} size={desktop ? 20 : 30} color="#0B0B10" style={!state.playing && { marginLeft: 3 }} />
    </Pressable>
  );
  const back10 = <IconButton icon="play-back" size={desktop ? 18 : 22} bg="transparent" label="Voltar 10 segundos" onPress={() => actions.skip(-10)} disabled={!state.ready} />;
  const fwd10 = <IconButton icon="play-forward" size={desktop ? 18 : 22} bg="transparent" label="Avançar 10 segundos" onPress={() => actions.skip(10)} disabled={!state.ready} />;
  const toneStat = <Stat label="Tom" value={toneLabel} active={pendingTone !== 0} onPress={() => setSheet('tone')} />;
  const speedStat = <Stat label="Velocidade" value={`${Math.round(settings.rate * 100)}%`} active={settings.rate !== 1} onPress={() => setSheet('speed')} />;

  return (
    <View style={{ flex: 1 }}>
      {state.playing && <KeepAwake />}
      <ScrollView contentContainerStyle={[styles.scroll, { paddingBottom: desktop ? S.xxl : insets.bottom + 230 }]} showsVerticalScrollIndicator={false}>
        {header}

        {/* predefinições */}
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.presets} style={{ marginHorizontal: -S.lg }}>
          <Pill label="Todas" icon="apps" active={preset === 'all'} onPress={() => actions.preset('all')} />
          {stems.map((s) => (
            <Pill
              key={s.name}
              label={`Sem ${stemMeta(s.name).label.split(' ')[0].toLowerCase()}`}
              active={preset === `without:${s.name}`}
              onPress={() => actions.preset('without', s.name)}
            />
          ))}
          <Pill label="Só voz" icon="mic" active={preset === 'only:vocals'} onPress={() => actions.preset('only', 'vocals')} />
        </ScrollView>

        {/* faixas */}
        <View style={styles.group}>
          {stems.map((s, i) => (
            <StemRow
              key={s.name}
              name={s.name}
              mix={tracks[s.name] ?? DEFAULT_MIX}
              anySolo={anySolo}
              last={i === stems.length - 1}
              onChange={onTrack}
            />
          ))}
        </View>

        {/* ferramentas */}
        <View style={styles.tools}>
          {!desktop && <Tool icon="repeat" label="Loop A‑B" active={loop.enabled} onPress={() => setSheet('loop')} />}
          {!desktop && <Tool icon="share-outline" label="Exportar" onPress={() => setSheet('export')} />}
          <Tool icon="refresh" label="Restaurar" onPress={actions.reset} />
        </View>
      </ScrollView>

      {/* dock de reprodução */}
      {desktop ? (
        /* desktop: barra de reprodução fixa no rodapé (estilo Apple Music / Spotify) */
        <View style={styles.bar}>
          <View style={styles.barLeft}>
            <Artwork song={song} size={48} radius={8} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <T numberOfLines={1} style={{ fontWeight: '600', fontSize: 14 }}>
                {song.title}
              </T>
              <T variant="small" numberOfLines={1}>
                {phase.kind === 'idle' ? song.artist || ' ' : phase.kind === 'error' ? phase.message : phase.label}
              </T>
            </View>
          </View>
          <View style={styles.barCenter}>
            <View style={styles.barTransport}>
              {back10}
              {playEl}
              {fwd10}
            </View>
            {scrubEl}
          </View>
          <View style={styles.barRight}>
            {toneStat}
            {speedStat}
            <IconButton icon="repeat" size={18} bg="transparent" active={loop.enabled} label="Loop A-B" onPress={() => setSheet('loop')} />
            <IconButton icon="share-outline" size={18} bg="transparent" label="Exportar" onPress={() => setSheet('export')} />
          </View>
          {phase.kind === 'downloading' && (
            <View style={styles.barProgress}>
              <ProgressBar value={phase.progress} height={2} color={C.primary} />
            </View>
          )}
          {phase.kind === 'error' && (
            <View style={{ position: 'absolute', left: S.lg, top: -48 }}>
              <Button title="Tentar de novo" small variant="secondary" icon="refresh" onPress={actions.retryLoad} />
            </View>
          )}
        </View>
      ) : (
      <View style={[styles.dockWrap, { paddingBottom: insets.bottom + S.sm }]} pointerEvents="box-none">
        <Glass radius={30} style={styles.dock}>
          {phaseEl}

          {scrubEl}

          <View style={styles.transport}>
            {toneStat}
            {back10}
            {playEl}
            {fwd10}
            {speedStat}
          </View>
        </Glass>
      </View>
      )}

      {/* tom */}
      <Sheet visible={sheet === 'tone'} onClose={() => setSheet(null)} title="Tom">
        <Stepper
          value={toneLabel}
          caption={formatSemitones(pendingTone)}
          onMinus={() => changeTone(-1)}
          onPlus={() => changeTone(1)}
          minusDisabled={pendingTone <= -12}
          plusDisabled={pendingTone >= 12}
          minusLabel="Baixar meio tom"
          plusLabel="Subir meio tom"
        />
        {!!song.key && (
          <T variant="dim" style={{ textAlign: 'center' }}>
            {pendingTone ? `${song.key} → ${shownKey}` : `${song.key} · ${keyNamePt(song.key)}`}
          </T>
        )}
        <View style={{ gap: S.sm }}>
          <T variant="label">Tom original da música</T>
          <View style={styles.keyGrid}>
            {KEYS.map((k) => (
              <Pressable
                key={k}
                onPress={() => setKey(song.key === k ? '' : k)}
                style={[styles.keyCell, song.key === k && { backgroundColor: C.text }]}
                accessibilityRole="button"
                accessibilityState={{ selected: song.key === k }}>
                <T style={{ fontWeight: '700', color: song.key === k ? '#0B0B10' : C.text }}>{k}</T>
              </Pressable>
            ))}
          </View>
        </View>
        <Button title="Voltar ao original" variant="secondary" disabled={pendingTone === 0} onPress={() => changeTone(-pendingTone)} />
      </Sheet>

      {/* velocidade */}
      <Sheet visible={sheet === 'speed'} onClose={() => setSheet(null)} title="Velocidade">
        <Stepper
          value={`${Math.round(settings.rate * 100)}%`}
          caption={song.bpm ? `${Math.round(song.bpm * settings.rate)} BPM` : 'O tom não muda'}
          onMinus={() => actions.setRate(Math.max(0.5, settings.rate - 0.05))}
          onPlus={() => actions.setRate(Math.min(1.5, settings.rate + 0.05))}
          minusDisabled={settings.rate <= 0.5}
          plusDisabled={settings.rate >= 1.5}
          minusLabel="Mais devagar"
          plusLabel="Mais rápido"
        />
        <View style={styles.speedRow}>
          {SPEEDS.map((r) => (
            <Pill key={r} label={`${Math.round(r * 100)}%`} active={Math.abs(settings.rate - r) < 0.001} onPress={() => actions.setRate(r)} />
          ))}
        </View>
      </Sheet>

      {/* loop */}
      <Sheet visible={sheet === 'loop'} onClose={() => setSheet(null)} title="Repetir trecho">
        <T variant="dim">Toque em A e B enquanto a música toca para marcar o começo e o fim do trecho.</T>
        <View style={styles.row}>
          <Button
            title={hasLoop ? `A  ${formatTime(loop.a)}` : 'Marcar A'}
            variant="secondary"
            onPress={() => actions.setLoopPoint('a')}
            disabled={!state.ready}
            style={{ flex: 1 }}
          />
          <Button
            title={hasLoop ? `B  ${formatTime(loop.b)}` : 'Marcar B'}
            variant="secondary"
            onPress={() => actions.setLoopPoint('b')}
            disabled={!state.ready}
            style={{ flex: 1 }}
          />
        </View>
        <View style={styles.row}>
          <Button
            title={loop.enabled ? 'Repetindo' : 'Repetir'}
            icon="repeat"
            variant={loop.enabled ? 'primary' : 'light'}
            onPress={actions.toggleLoop}
            disabled={!hasLoop}
            style={{ flex: 1 }}
          />
          <Button title="Limpar" variant="ghost" onPress={actions.clearLoop} disabled={!hasLoop} style={{ flex: 1 }} />
        </View>
      </Sheet>

      {/* exportar */}
      <Sheet visible={sheet === 'export'} onClose={() => setSheet(null)} title="Exportar">
        <Button title="Exportar mix atual (MP3)" icon="musical-notes" variant="light" onPress={exportMix} loading={exporting} disabled={busy} />
        <T variant="small" style={{ textAlign: 'center', color: C.textMute }}>
          {exporting ? 'Gerando o mix no servidor…' : 'Com os volumes, o tom e a velocidade escolhidos.'}
        </T>
        <View style={{ gap: S.sm }}>
          <T variant="label">Faixas separadas</T>
          <View style={styles.group}>
            {stems.map((s, i) => {
              const m = stemMeta(s.name);
              return <ListRow key={s.name} icon={m.icon} iconColor="#FFFFFF" title={m.label} onPress={() => shareStem(s.name)} last={i === stems.length - 1} />;
            })}
          </View>
        </View>
      </Sheet>
    </View>
  );
}

const DEFAULT_MIX: TrackMix = { volume: 1, muted: false, solo: false };

function Stat({ label, value, active, onPress }: { label: string; value: string; active?: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={`${label}: ${value}`} style={({ pressed }) => [styles.stat, pressed && { opacity: 0.6 }]}>
      <T style={[styles.statValue, active && { color: C.primary }, tabular]}>{value}</T>
      <T variant="small" style={{ fontSize: 11 }}>
        {label}
      </T>
    </Pressable>
  );
}

function Tool({ icon, label, active, onPress }: { icon: 'repeat' | 'share-outline' | 'refresh'; label: string; active?: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" style={({ pressed }) => [styles.tool, pressed && { opacity: 0.6 }]}>
      <View style={[styles.toolIcon, active && { backgroundColor: C.primary }]}>
        <Ionicons name={icon} size={20} color={C.text} />
      </View>
      <T variant="small">{label}</T>
    </Pressable>
  );
}

function Stepper(p: {
  value: string;
  caption: string;
  onMinus: () => void;
  onPlus: () => void;
  minusDisabled?: boolean;
  plusDisabled?: boolean;
  minusLabel: string;
  plusLabel: string;
}) {
  return (
    <View style={styles.stepper}>
      <IconButton icon="remove" size={24} label={p.minusLabel} onPress={p.onMinus} disabled={p.minusDisabled} />
      <View style={{ alignItems: 'center', flex: 1 }}>
        <T style={[styles.bigValue, tabular]}>{p.value}</T>
        <T variant="small">{p.caption}</T>
      </View>
      <IconButton icon="add" size={24} label={p.plusLabel} onPress={p.onPlus} disabled={p.plusDisabled} />
    </View>
  );
}

const styles = StyleSheet.create({
  scroll: { paddingHorizontal: S.xl, gap: S.lg, width: '100%', maxWidth: 1040, alignSelf: 'center' },
  presets: { gap: S.sm, paddingHorizontal: S.lg },
  group: { backgroundColor: C.surface, borderRadius: R.lg, overflow: 'hidden' },
  tools: { flexDirection: 'row', justifyContent: 'center', gap: S.xxl, paddingTop: S.xs },
  tool: { alignItems: 'center', gap: 6 },
  toolIcon: { width: 48, height: 48, borderRadius: 24, backgroundColor: C.surface2, alignItems: 'center', justifyContent: 'center' },
  dockWrap: { position: 'absolute', left: 0, right: 0, bottom: 0, paddingHorizontal: S.md, alignItems: 'center' },
  dock: { width: '100%', maxWidth: 720, paddingHorizontal: S.lg, paddingTop: S.md, paddingBottom: S.md, gap: 2 },
  phase: { flexDirection: 'row', alignItems: 'center', gap: S.sm, paddingBottom: S.sm },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: S.lg,
    height: 88,
    paddingHorizontal: S.lg,
    backgroundColor: '#0E0E14',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(255,255,255,0.12)',
  },
  barLeft: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: S.md, minWidth: 0 },
  barCenter: { flex: 1.6, maxWidth: 640, gap: 0 },
  barTransport: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: S.lg, marginBottom: -4 },
  barRight: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: S.xs },
  barProgress: { position: 'absolute', left: 0, right: 0, top: 0 },
  timeRow: { flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 2, marginTop: -2 },
  time: { fontSize: 12, color: C.textDim },
  transport: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: S.xs },
  play: { width: 64, height: 64, borderRadius: 32, backgroundColor: C.text, alignItems: 'center', justifyContent: 'center' },
  playSmall: { width: 40, height: 40, borderRadius: 20 },
  stat: { width: 72, alignItems: 'center', gap: 1 },
  statValue: { fontSize: 17, fontWeight: '700' },
  loopTrack: { position: 'absolute', left: 10, right: 10, top: 12, height: 4 },
  loopBar: { position: 'absolute', height: 4, backgroundColor: C.warning, borderRadius: 2, opacity: 0.7 },
  row: { flexDirection: 'row', gap: S.sm },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: S.md },
  bigValue: { fontSize: 44, fontWeight: '800', letterSpacing: -1 },
  speedRow: { flexDirection: 'row', flexWrap: 'wrap', gap: S.sm, justifyContent: 'center' },
  keyGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: S.sm },
  keyCell: { width: 52, height: 42, borderRadius: R.sm, backgroundColor: C.surface2, alignItems: 'center', justifyContent: 'center' },
});
