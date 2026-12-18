import Ionicons from '@expo/vector-icons/Ionicons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Image } from 'expo-image';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useMemo, useState } from 'react';
import { FlatList, Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Glass } from '@/components/glass';
import { Button, EmptyState, Loading, T } from '@/components/ui';
import { C, R, S } from '@/constants/theme';
import { api, errorMessage, type YouTubeEntry } from '@/lib/api';
import { notify } from '@/lib/dialog';
import { formatTime } from '@/lib/music';

const MAX_IMPORT = 100;
const MAX_DURATION = 20 * 60;

export default function YouTubeScreen() {
  const { url } = useLocalSearchParams<{ url: string }>();
  const insets = useSafeAreaInsets();
  const qc = useQueryClient();
  // null = seleção padrão (todas as músicas importáveis, até o limite)
  const [picked, setSelected] = useState<Set<string> | null>(null);

  const resolved = useQuery({
    queryKey: ['youtube', url],
    queryFn: () => api.youtubeResolve(url ?? ''),
    enabled: !!url,
    retry: false,
    staleTime: 5 * 60_000,
  });

  const importable = useMemo(
    () => (resolved.data?.entries ?? []).filter((e) => !e.durationSec || e.durationSec <= MAX_DURATION),
    [resolved.data]
  );

  const selected = useMemo(() => picked ?? new Set(importable.slice(0, MAX_IMPORT).map((e) => e.id)), [picked, importable]);

  const doImport = useMutation({
    mutationFn: (items: YouTubeEntry[]) =>
      api.youtubeImport(items, resolved.data?.kind === 'playlist' ? { id: resolved.data.id, title: resolved.data.title } : undefined),
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: ['songs'] });
      if (r.songs.length === 1 && resolved.data?.kind !== 'playlist') {
        router.replace(`/song/${r.songs[0].id}`);
      } else {
        router.dismissTo('/');
      }
      if (r.skipped > 0) notify('Importação iniciada', `${r.skipped} música(s) já estavam na biblioteca ou eram longas demais e não foram baixadas de novo.`);
    },
    onError: (e) => notify('Não foi possível importar', errorMessage(e)),
  });

  if (resolved.isLoading) return <Loading text="Lendo o link do YouTube…" />;
  if (resolved.isError) {
    return (
      <EmptyState icon="logo-youtube" title="Não foi possível ler o link" text={errorMessage(resolved.error)}>
        <Button title="Tentar novamente" icon="refresh" onPress={() => resolved.refetch()} />
      </EmptyState>
    );
  }
  const data = resolved.data!;
  const toggle = (id: string) =>
    setSelected(() => {
      const next = new Set(selected);
      if (next.has(id)) next.delete(id);
      else if (next.size < MAX_IMPORT) next.add(id);
      else notify('Limite atingido', `Importe até ${MAX_IMPORT} músicas por vez.`);
      return next;
    });
  const allSelected = selected.size === Math.min(importable.length, MAX_IMPORT) && importable.length > 0;

  return (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      <Stack.Screen options={{ title: data.kind === 'playlist' ? 'Playlist' : 'Música' }} />
      <FlatList
        data={data.entries}
        keyExtractor={(e) => e.id}
        contentContainerStyle={{ padding: S.lg, paddingBottom: 120, gap: S.sm, width: '100%', maxWidth: 820, alignSelf: 'center' }}
        ListHeaderComponent={
          <View style={{ gap: S.xs, marginBottom: S.sm }}>
            <T variant="h2" numberOfLines={2}>
              {data.title}
            </T>
            <T variant="small">
              {[data.author, `${data.entries.length} ${data.entries.length === 1 ? 'item' : 'itens'}`].filter(Boolean).join(' · ')}
            </T>
            {data.kind === 'playlist' && importable.length > 0 && (
              <Pressable
                onPress={() => setSelected(allSelected ? new Set() : new Set(importable.slice(0, MAX_IMPORT).map((e) => e.id)))}
                style={styles.selectAll}>
                <Ionicons name={allSelected ? 'checkmark-circle' : 'ellipse-outline'} size={20} color={C.text} />
                <T style={{ fontWeight: '600' }}>{allSelected ? 'Desmarcar todas' : 'Selecionar todas'}</T>
              </Pressable>
            )}
          </View>
        }
        ListEmptyComponent={<T variant="dim">Nenhuma música encontrada neste link.</T>}
        renderItem={({ item }) => {
          const tooLong = item.durationSec > MAX_DURATION;
          const on = selected.has(item.id);
          return (
            <Pressable
              disabled={tooLong}
              onPress={() => toggle(item.id)}
              style={({ pressed }) => [styles.item, on && { backgroundColor: C.surface2 }, tooLong && { opacity: 0.4 }, pressed && { opacity: 0.7 }]}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: on, disabled: tooLong }}>
              <Image source={item.thumbnail} style={styles.thumb} contentFit="cover" />
              <View style={{ flex: 1, gap: 2 }}>
                <T numberOfLines={2} style={{ fontWeight: '600' }}>
                  {item.title}
                </T>
                <T variant="small" numberOfLines={1}>
                  {[item.artist, item.durationSec ? formatTime(item.durationSec) : '', tooLong ? 'muito longa' : '']
                    .filter(Boolean)
                    .join(' · ')}
                </T>
              </View>
              <Ionicons name={on ? 'checkmark-circle' : 'ellipse-outline'} size={24} color={on ? C.text : C.textMute} />
            </Pressable>
          );
        }}
      />
      <View style={[styles.footer, { paddingBottom: insets.bottom + S.md }]} pointerEvents="box-none">
        <Glass radius={999} style={{ padding: 6, width: '100%', maxWidth: 560 }}>
        <Button
          variant="light"
          title={selected.size === 0 ? 'Selecione músicas' : `Importar e separar ${selected.size} ${selected.size === 1 ? 'música' : 'músicas'}`}
          icon="download"
          disabled={selected.size === 0}
          loading={doImport.isPending}
          onPress={() => doImport.mutate(data.entries.filter((e) => selected.has(e.id)))}
        />
        </Glass>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  item: { flexDirection: 'row', alignItems: 'center', gap: S.md, padding: S.sm, borderRadius: R.md },
  thumb: { width: 76, height: 48, borderRadius: 10, backgroundColor: C.surface2 },
  selectAll: { flexDirection: 'row', gap: S.sm, alignItems: 'center', paddingVertical: S.sm },
  footer: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: S.lg,
    alignItems: 'center',
  },
});
