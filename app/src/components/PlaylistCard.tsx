import Ionicons from '@expo/vector-icons/Ionicons';
import { Pressable, StyleSheet, View } from 'react-native';

import { C, R, S } from '@/constants/theme';
import { isHovered } from '@/lib/platform';
import { playlistSummary, type Playlist } from '@/lib/playlists';

import { Artwork } from './SongCard';
import { T } from './ui';

/** Capa da playlist: mosaico com as quatro primeiras músicas (ou só a primeira). */
export function PlaylistArt({ playlist, size, radius = R.md }: { playlist: Playlist; size: number; radius?: number }) {
  const tiles = playlist.songs.length >= 4 ? playlist.songs.slice(0, 4) : playlist.songs.slice(0, 1);
  const each = tiles.length === 4 ? size / 2 : size;
  return (
    <View style={{ width: size, height: size, borderRadius: radius, overflow: 'hidden', flexDirection: 'row', flexWrap: 'wrap' }}>
      {tiles.map((s) => (
        <Artwork key={s.id} song={s} size={each} radius={0} />
      ))}
    </View>
  );
}

/** Linha da lista (celular) ou cartão da grade (desktop, com `tile`). */
export function PlaylistCard({ playlist, onPress, tile }: { playlist: Playlist; onPress: () => void; tile?: number }) {
  const text = (
    <>
      <T numberOfLines={1} style={{ fontWeight: '600', fontSize: tile ? 14 : 16 }}>
        {playlist.title}
      </T>
      <T variant="small" numberOfLines={1}>
        {playlistSummary(playlist)}
      </T>
    </>
  );
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`Playlist ${playlist.title}, ${playlistSummary(playlist)}`}
      style={(st) => [tile ? [styles.tile, { width: tile }] : styles.row, (st.pressed || isHovered(st)) && { backgroundColor: C.surface }]}>
      <PlaylistArt playlist={playlist} size={tile ? tile - 16 : 60} />
      <View style={tile ? { gap: 2, paddingHorizontal: 2 } : { flex: 1, gap: 3 }}>{text}</View>
      {!tile && <Ionicons name="chevron-forward" size={16} color={C.textMute} />}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: S.md + 2, padding: S.sm, borderRadius: R.lg },
  tile: { padding: 8, gap: 8, borderRadius: R.lg },
});
