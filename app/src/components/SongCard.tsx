import Ionicons from '@expo/vector-icons/Ionicons';
import { Image } from 'expo-image';
import { memo } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { C, R, S } from '@/constants/theme';
import type { Song } from '@/lib/api';
import { formatTime } from '@/lib/music';
import { downloadsHere, isHovered } from '@/lib/platform';
import { STEM_ORDER } from '@/lib/stems';

import { ProgressBar, T } from './ui';

export function statusInfo(song: Song): { text: string; color: string } {
  switch (song.status) {
    case 'downloading':
      if (downloadsHere || !song.detail) return { text: 'Baixando do YouTube…', color: C.youtube };
      return { text: song.detail.includes('no Mac') ? 'Abra o Esdras no Mac para baixar' : 'Aguardando o YouTube…', color: C.youtube };
    case 'uploaded':
    case 'processing':
      if (song.progress > 0) return { text: `Separando faixas · ${song.progress}%`, color: C.warning };
      if (song.detail) return { text: song.detail.replace('Na fila do separador', 'Na fila'), color: C.warning };
      return { text: 'Separando faixas…', color: C.warning };
    case 'succeeded':
      return { text: `${song.stems.length} faixas`, color: C.success };
    case 'failed':
      return { text: 'Falhou · toque para tentar de novo', color: C.danger };
  }
}

/** As miniaturas hqdefault do YouTube são 4:3 com faixas pretas; recorta só o 16:9 do meio. */
function ytCrop(url: string, size: number) {
  if (!/ytimg\.com\/vi\/.+\/(hq|sd|mq)default/.test(url)) return StyleSheet.absoluteFill;
  const h = (size * 4) / 3;
  const w = (size * 16) / 9;
  return { position: 'absolute' as const, width: w, height: h, left: (size - w) / 2, top: (size - h) / 2 };
}

export function Artwork({ song, size = 60, radius = R.md }: { song: Pick<Song, 'thumbnail'>; size?: number; radius?: number }) {
  return (
    <View style={[styles.art, { width: size, height: size, borderRadius: radius }]}>
      {song.thumbnail ? (
        <Image source={song.thumbnail} style={ytCrop(song.thumbnail, size)} contentFit="cover" transition={150} />
      ) : (
        <Ionicons name="musical-notes" size={size * 0.4} color={C.primary} />
      )}
    </View>
  );
}

export const SongCard = memo(function SongCard({ song, onPress, onLongPress }: { song: Song; onPress: () => void; onLongPress?: () => void }) {
  const info = statusInfo(song);
  const pending = song.status === 'downloading' || song.status === 'processing' || song.status === 'uploaded';
  const meta = [song.artist, song.durationSec ? formatTime(song.durationSec) : '', song.key ? `Tom ${song.key}` : '']
    .filter(Boolean)
    .join(' · ');
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      style={(st) => [styles.row, (st.pressed || isHovered(st)) && { backgroundColor: C.surface }]}
      accessibilityRole="button"
      accessibilityLabel={`${song.title}, ${info.text}`}>
      <Artwork song={song} />
      <View style={{ flex: 1, gap: 3 }}>
        <T numberOfLines={1} style={{ fontWeight: '600', fontSize: 16 }}>
          {song.title}
        </T>
        <T variant="small" numberOfLines={1}>
          {meta || (song.source === 'youtube' ? 'YouTube' : 'Arquivo enviado')}
        </T>
        {song.status === 'succeeded' ? (
          <View style={styles.dots}>
            {STEM_ORDER.filter((n) => song.stems.some((s) => s.name === n)).map((n) => (
              <View key={n} style={[styles.dot, { backgroundColor: 'rgba(255,255,255,0.55)' }]} />
            ))}
          </View>
        ) : (
          <View style={{ gap: 5 }}>
            <T variant="small" style={{ color: info.color, fontSize: 12, fontWeight: '600' }} numberOfLines={1}>
              {info.text}
            </T>
            {pending && song.status === 'processing' && song.progress > 0 && <ProgressBar value={song.progress / 100} color={C.warning} height={3} />}
          </View>
        )}
      </View>
      {song.source === 'youtube' && <Ionicons name="logo-youtube" size={15} color={C.textMute} />}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: S.md + 2, paddingVertical: S.sm, paddingHorizontal: S.sm, borderRadius: R.lg },
  art: { backgroundColor: C.primaryDim, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  tile: { padding: 8, gap: 8, borderRadius: R.lg },
  tilePlay: {
    position: 'absolute',
    right: 10,
    bottom: 10,
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: C.text,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dots: { flexDirection: 'row', gap: 4, marginTop: 2 },
  dot: { width: 6, height: 6, borderRadius: 3 },
});

/** Cartão em grade (biblioteca no desktop). */
export const SongTile = memo(function SongTile({ song, size, onPress, onLongPress }: { song: Song; size: number; onPress: () => void; onLongPress?: () => void }) {
  const info = statusInfo(song);
  const pending = song.status === 'downloading' || song.status === 'processing' || song.status === 'uploaded';
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      accessibilityRole="button"
      accessibilityLabel={`${song.title}, ${info.text}`}
      style={(st) => [styles.tile, { width: size }, isHovered(st) && { backgroundColor: C.surface }]}>
      {(st) => (
        <>
          <View>
            <Artwork song={song} size={size - 16} radius={R.md} />
            {isHovered(st) && song.status === 'succeeded' && (
              <View style={styles.tilePlay}>
                <Ionicons name="play" size={20} color="#0B0B10" style={{ marginLeft: 2 }} />
              </View>
            )}
          </View>
          <View style={{ gap: 2, paddingHorizontal: 2 }}>
            <T numberOfLines={1} style={{ fontWeight: '600', fontSize: 14 }}>
              {song.title}
            </T>
            <T variant="small" numberOfLines={1} style={pending ? { color: info.color } : song.status === 'failed' ? { color: C.danger } : undefined}>
              {song.status === 'succeeded' ? song.artist || (song.durationSec ? formatTime(song.durationSec) : '') : info.text}
            </T>
            {pending && song.status === 'processing' && song.progress > 0 && <ProgressBar value={song.progress / 100} color={C.warning} height={3} />}
          </View>
        </>
      )}
    </Pressable>
  );
});
