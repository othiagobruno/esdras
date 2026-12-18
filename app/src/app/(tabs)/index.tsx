import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import Ionicons from '@expo/vector-icons/Ionicons';
import { FlatList, Pressable, RefreshControl, StyleSheet, useWindowDimensions, View } from 'react-native';

import { PlaylistCard } from '@/components/PlaylistCard';
import { SongCard, SongTile } from '@/components/SongCard';
import { Button, EmptyState, Field, IconButton, LargeTitle, Loading, Screen, T, useTabBarSpace } from '@/components/ui';
import { C, R, S } from '@/constants/theme';
import { api, errorMessage, type Song } from '@/lib/api';
import { deleteSongCache } from '@/lib/cache';
import { useSession } from '@/lib/session';
import { SIDEBAR_WIDTH, useDesktop } from '@/lib/platform';
import { confirm, notify } from '@/lib/dialog';
import { groupByPlaylist, isPending } from '@/lib/playlists';

export default function LibraryScreen() {
  const qc = useQueryClient();
  const bottom = useTabBarSpace();
  const [search, setSearch] = useState('');
  const desktop = useDesktop();
  const { user } = useSession();
  const { width } = useWindowDimensions();
  // grade de capas no desktop
  const gridWidth = Math.min(width - SIDEBAR_WIDTH, 1400) - S.lg * 2;
  const cols = desktop ? Math.max(2, Math.floor(gridWidth / 196)) : 1;
  const tile = Math.floor(gridWidth / cols);
  const songs = useQuery({
    queryKey: ['songs'],
    queryFn: api.songs,
    // atualiza sozinho enquanto houver músicas sendo baixadas/separadas
    refetchInterval: (q) => ((q.state.data ?? []).some(isPending) ? 4000 : false),
  });

  const del = useMutation({
    mutationFn: (id: string) => api.deleteSong(id),
    onSuccess: (_d, id) => {
      deleteSongCache(id);
      qc.setQueryData<Song[]>(['songs'], (old) => (old ?? []).filter((s) => s.id !== id));
    },
    onError: (e) => notify('Não foi possível excluir', errorMessage(e)),
  });

  // a busca olha todas as músicas; sem busca, as de playlists ficam dentro delas
  const { playlists, filtered } = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = songs.data ?? [];
    if (q) return { playlists: [], filtered: list.filter((s) => `${s.title} ${s.artist}`.toLowerCase().includes(q)) };
    const g = groupByPlaylist(list);
    return { playlists: g.playlists, filtered: g.loose };
  }, [songs.data, search]);

  const count = songs.data?.length ?? 0;
  const processing = (songs.data ?? []).filter(isPending).length;
  const failed = (songs.data ?? []).filter((s) => s.status === 'failed').length;

  const retryFailed = useMutation({
    mutationFn: api.retryFailed,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['songs'] }),
    onError: (e) => notify('Não foi possível tentar de novo', errorMessage(e)),
  });

  const askDelete = async (song: Song) => {
    if (await confirm('Excluir música?', `“${song.title}” e todas as faixas separadas serão apagadas.`, 'Excluir', true)) {
      del.mutate(song.id);
    }
  };

  const header = (inScroll: boolean) => (
    <View>
      <LargeTitle
        inScroll={inScroll}
        title="Biblioteca"
        subtitle={
          count ? `${count} ${count === 1 ? 'música' : 'músicas'}${processing ? ` · ${processing} em processamento` : ''}` : undefined
        }
        right={<IconButton icon="add" glass label="Adicionar música" onPress={() => router.push('/add')} />}
      />
      {count > 0 && (
        <View style={{ paddingHorizontal: S.lg, paddingBottom: S.sm, maxWidth: desktop ? 480 : undefined }}>
          <Field icon="search" placeholder="Buscar música ou artista" value={search} onChangeText={setSearch} returnKeyType="search" />
        </View>
      )}
      {failed > 0 && (
        <View style={[styles.banner, styles.failBanner]}>
          <Ionicons name="alert-circle-outline" size={20} color={C.text} />
          <View style={{ flex: 1 }}>
            <T style={{ fontWeight: '600', fontSize: 15 }}>
              {failed === 1 ? '1 música não foi processada' : `${failed} músicas não foram processadas`}
            </T>
            <T variant="small">Elas voltam para a fila e são baixadas e separadas aos poucos.</T>
          </View>
          <Button
            title="Tentar de novo"
            small
            variant="secondary"
            icon="refresh"
            loading={retryFailed.isPending}
            onPress={() => retryFailed.mutate()}
          />
        </View>
      )}
      {count > 0 && !user?.email && (
        <Pressable onPress={() => router.push('/account')} style={styles.banner} accessibilityRole="button">
          <Ionicons name="cloud-upload-outline" size={20} color={C.text} />
          <View style={{ flex: 1 }}>
            <T style={{ fontWeight: '600', fontSize: 15 }}>Salve sua biblioteca</T>
            <T variant="small">Crie uma conta para não perder suas músicas e usá-las no Mac.</T>
          </View>
          <Ionicons name="chevron-forward" size={16} color={C.textMute} />
        </Pressable>
      )}
      {playlists.length > 0 && (
        <View style={{ paddingBottom: S.lg }}>
          <T variant="h2" style={styles.section}>
            Playlists
          </T>
          <View style={cols > 1 ? { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: S.lg } : { paddingHorizontal: S.sm, gap: 2 }}>
            {playlists.map((p) => (
              <PlaylistCard key={p.id} playlist={p} tile={cols > 1 ? tile : undefined} onPress={() => router.push(`/playlist/${p.id}`)} />
            ))}
          </View>
        </View>
      )}
      {playlists.length > 0 && filtered.length > 0 && (
        <T variant="h2" style={styles.section}>
          Outras músicas
        </T>
      )}
    </View>
  );

  let body;
  if (songs.isLoading) body = <Loading text="Carregando sua biblioteca…" />;
  else if (songs.isError)
    body = (
      <EmptyState icon="cloud-offline" title="Não foi possível carregar" text={errorMessage(songs.error)}>
        <Button title="Tentar novamente" icon="refresh" onPress={() => songs.refetch()} />
      </EmptyState>
    );

  return (
    <Screen>
      {body ? (
        <>
          {header(false)}
          {body}
        </>
      ) : (
        <FlatList
          key={cols}
          numColumns={cols}
          columnWrapperStyle={cols > 1 ? { paddingHorizontal: S.lg } : undefined}
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={[styles.list, { paddingBottom: bottom }]}
          data={filtered}
          keyExtractor={(s) => s.id}
          refreshControl={<RefreshControl refreshing={songs.isRefetching} onRefresh={() => void songs.refetch()} tintColor={C.text} />}
          ListHeaderComponent={header(true)}
          ListEmptyComponent={
            search ? (
              <T variant="dim" style={{ textAlign: 'center', marginTop: S.xl }}>
                Nada encontrado para “{search}”.
              </T>
            ) : playlists.length > 0 ? undefined : (
              <EmptyState
                icon="musical-notes"
                title="Comece pela primeira música"
                text="Cole um link do YouTube ou envie um arquivo. Separamos voz, violão, bateria, baixo e teclado.">
                <Button title="Adicionar música" icon="add" onPress={() => router.push('/add')} style={{ marginTop: S.sm }} />
              </EmptyState>
            )
          }
          renderItem={({ item }) =>
            cols > 1 ? (
              <SongTile song={item} size={tile} onPress={() => router.push(`/song/${item.id}`)} onLongPress={() => askDelete(item)} />
            ) : (
            <View style={{ paddingHorizontal: S.sm }}>
              <SongCard song={item} onPress={() => router.push(`/song/${item.id}`)} onLongPress={() => askDelete(item)} />
            </View>
            )
          }
          ItemSeparatorComponent={() => <View style={{ height: 2 }} />}
        />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: S.md,
    marginHorizontal: S.lg,
    marginBottom: S.md,
    padding: S.md,
    borderRadius: R.lg,
    backgroundColor: C.surface2,
    maxWidth: 640,
  },
  section: { paddingHorizontal: S.lg, paddingBottom: S.sm },
  failBanner: { borderWidth: 1, borderColor: C.borderStrong },
  list: { flexGrow: 1, width: '100%', maxWidth: 1400, alignSelf: 'center' },
});
