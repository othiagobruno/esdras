import { useQuery } from '@tanstack/react-query';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useMemo } from 'react';
import { FlatList, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { PlaylistArt } from '@/components/PlaylistCard';
import { SongCard } from '@/components/SongCard';
import { EmptyState, Loading, Screen, T } from '@/components/ui';
import { R, S } from '@/constants/theme';
import { api, errorMessage } from '@/lib/api';
import { useDesktop } from '@/lib/platform';
import { groupByPlaylist, isPending, playlistSummary } from '@/lib/playlists';

export default function PlaylistScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const insets = useSafeAreaInsets();
  const desktop = useDesktop();
  const songs = useQuery({
    queryKey: ['songs'],
    queryFn: api.songs,
    refetchInterval: (q) => ((q.state.data ?? []).some(isPending) ? 4000 : false),
  });
  const playlist = useMemo(() => groupByPlaylist(songs.data ?? []).playlists.find((p) => p.id === id), [songs.data, id]);

  if (songs.isLoading) return <Loading />;
  if (!playlist) {
    return (
      <Screen>
        <EmptyState
          icon="musical-notes"
          title="Playlist vazia"
          text={songs.isError ? errorMessage(songs.error) : 'As músicas desta playlist foram excluídas.'}
        />
      </Screen>
    );
  }
  return (
    <Screen image={playlist.songs[0].thumbnail || undefined}>
      <Stack.Screen options={{ title: '' }} />
      <FlatList
        data={playlist.songs}
        keyExtractor={(s) => s.id}
        contentContainerStyle={{ paddingTop: insets.top + 64, paddingHorizontal: S.sm, paddingBottom: insets.bottom + S.xxl, width: '100%', maxWidth: 960, alignSelf: 'center' }}
        ListHeaderComponent={
          <View style={{ flexDirection: desktop ? 'row' : 'column', alignItems: desktop ? 'flex-end' : 'center', gap: S.lg, padding: S.md, paddingBottom: S.xl }}>
            <PlaylistArt playlist={playlist} size={desktop ? 196 : 176} radius={R.lg} />
            <View style={{ gap: 4, alignItems: desktop ? 'flex-start' : 'center', flexShrink: 1 }}>
              <T variant="label">Playlist</T>
              <T variant="title" numberOfLines={2} style={desktop ? { fontSize: 36 } : { textAlign: 'center' }}>
                {playlist.title}
              </T>
              <T variant="dim">{playlistSummary(playlist)}</T>
            </View>
          </View>
        }
        renderItem={({ item }) => <SongCard song={item} onPress={() => router.push(`/song/${item.id}`)} />}
        ItemSeparatorComponent={() => <View style={{ height: 2 }} />}
      />
    </Screen>
  );
}
