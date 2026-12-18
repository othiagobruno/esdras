import Ionicons from '@expo/vector-icons/Ionicons';
import { useQuery } from '@tanstack/react-query';
import { router, usePathname } from 'expo-router';
import { useMemo } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { C, S } from '@/constants/theme';
import { api, type Song } from '@/lib/api';
import { groupByPlaylist, isPending } from '@/lib/playlists';
import { isDesktopShell, isHovered, SIDEBAR_WIDTH } from '@/lib/platform';
import { useSession } from '@/lib/session';

import { DragRegion } from './DragRegion';
import { Artwork } from './SongCard';
import type { IconName } from './ui';

const NAV: { href: '/' | '/add' | '/settings'; label: string; icon: IconName }[] = [
  { href: '/', label: 'Biblioteca', icon: 'albums-outline' },
  { href: '/add', label: 'Adicionar música', icon: 'add-circle-outline' },
  { href: '/settings', label: 'Ajustes', icon: 'settings-outline' },
];

/** Barra lateral do app de desktop: navegação, playlists e músicas avulsas. */
export function Sidebar() {
  const path = usePathname();
  const { user } = useSession();
  const songs = useQuery({
    queryKey: ['songs'],
    queryFn: api.songs,
    refetchInterval: (q) => ((q.state.data ?? []).some(isPending) ? 4000 : false),
  });

  const { playlists, loose } = useMemo(() => groupByPlaylist(songs.data ?? []), [songs.data]);

  const renderSong = (s: Song) => {
    const active = path === `/song/${s.id}`;
    return (
      <Pressable
        key={s.id}
        onPress={() => {
          if (active) return;
          // de uma música para outra: substitui a tela em vez de empilhar. Assim a anterior
          // fecha (para de tocar e libera a memória) e não ficam várias abertas por trás.
          if (path.startsWith('/song/')) router.replace(`/song/${s.id}`);
          else router.navigate(`/song/${s.id}`);
        }}
        accessibilityRole="button"
        accessibilityLabel={s.title}
        style={(st) => [styles.song, active ? styles.active : isHovered(st) && styles.hover]}>
        <Artwork song={s} size={34} radius={7} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.songTitle} numberOfLines={1}>
            {s.title}
          </Text>
          <Text style={[styles.songSub, isPending(s) && { color: C.warning }, s.status === 'failed' && { color: C.danger }]} numberOfLines={1}>
            {isPending(s)
              ? s.status === 'downloading'
                ? 'Baixando…'
                : `Separando${s.progress ? ` ${s.progress}%` : '…'}`
              : s.status === 'failed'
                ? 'Falhou'
                : s.artist || 'Sem artista'}
          </Text>
        </View>
      </Pressable>
    );
  };

  return (
    <View style={[styles.sidebar, isDesktopShell ? styles.vibrant : styles.solid]}>
      {/* espaço dos botões da janela do macOS (área de arrastar) */}
      <View style={styles.titlebar}>
        <DragRegion />
      </View>
      <View style={{ gap: 2, paddingHorizontal: S.sm }}>
        {NAV.map((n) => (
          <Item key={n.href} label={n.label} icon={n.icon} active={path === n.href} onPress={() => router.navigate(n.href)} />
        ))}
      </View>

      <Text style={styles.section}>{playlists.length > 0 ? 'Playlists' : 'Músicas'}</Text>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: S.sm, paddingBottom: S.lg, gap: 1 }}>
        {playlists.map((p) => (
          <View key={p.id} style={{ paddingBottom: S.sm }}>
            <Item
              label={p.title}
              icon="list-outline"
              active={path === `/playlist/${p.id}`}
              onPress={() => router.navigate(`/playlist/${p.id}`)}
            />
            {p.songs.map((s) => renderSong(s))}
          </View>
        ))}
        {playlists.length > 0 && loose.length > 0 && <Text style={[styles.section, { paddingHorizontal: S.sm }]}>Outras músicas</Text>}
        {loose.map((s) => renderSong(s))}
        {songs.data?.length === 0 && <Text style={[styles.songSub, { padding: S.sm }]}>Nenhuma música ainda.</Text>}
      </ScrollView>
      <View style={styles.footer}>
        <Item
          label={user?.email || 'Entrar ou criar conta'}
          icon={user?.email ? 'person-circle-outline' : 'person-add-outline'}
          active={path === '/account'}
          onPress={() => router.navigate(user?.email ? '/settings' : '/account')}
        />
      </View>
    </View>
  );
}

function Item({ label, icon, active, onPress }: { label: string; icon: IconName; active: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="link" style={(st) => [styles.item, active ? styles.active : isHovered(st) && styles.hover]}>
      <Ionicons name={icon} size={18} color={active ? C.text : C.textDim} />
      <Text style={[styles.itemText, active && { color: C.text }, { flex: 1 }]} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  sidebar: { width: SIDEBAR_WIDTH, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: 'rgba(255,255,255,0.10)' },
  vibrant: { backgroundColor: 'rgba(18,18,26,0.55)' },
  solid: { backgroundColor: '#0C0C12' },
  titlebar: { height: 52 },
  footer: { padding: S.sm, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: 'rgba(255,255,255,0.08)' },
  item: { flexDirection: 'row', alignItems: 'center', gap: 10, height: 34, paddingHorizontal: 10, borderRadius: 8 },
  itemText: { color: C.textDim, fontSize: 14, fontWeight: '500' },
  active: { backgroundColor: 'rgba(255,255,255,0.12)' },
  hover: { backgroundColor: 'rgba(255,255,255,0.06)' },
  section: { color: C.textMute, fontSize: 12, fontWeight: '600', paddingHorizontal: S.lg + 2, marginTop: S.xl, marginBottom: S.sm },
  song: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 6, borderRadius: 8 },
  songTitle: { color: C.text, fontSize: 13, fontWeight: '500' },
  songSub: { color: C.textDim, fontSize: 12 },
});
