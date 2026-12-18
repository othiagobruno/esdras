import Ionicons from '@expo/vector-icons/Ionicons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Platform, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Mixer } from '@/components/mixer/Mixer';
import { Artwork, statusInfo } from '@/components/SongCard';
import { Badge, Button, EmptyState, Field, IconButton, Loading, ProgressBar, Screen, Sheet, T } from '@/components/ui';
import { C, R, S } from '@/constants/theme';
import { api, errorMessage, type Song } from '@/lib/api';
import { deleteSongCache } from '@/lib/cache';
import { confirm, notify } from '@/lib/dialog';
import { formatTime } from '@/lib/music';
import { downloadsHere, useDesktop } from '@/lib/platform';

const pending = (s?: Song) => !!s && (s.status === 'downloading' || s.status === 'processing' || s.status === 'uploaded');

export default function SongScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);

  const song = useQuery({
    queryKey: ['song', id],
    queryFn: () => api.song(id!),
    enabled: !!id,
    refetchInterval: (q) => (pending(q.state.data) ? 3000 : false),
  });

  const retry = useMutation({
    mutationFn: () => api.retrySong(id!),
    onSuccess: (s) => {
      qc.setQueryData(['song', id], s);
      qc.invalidateQueries({ queryKey: ['songs'] });
    },
    onError: (e) => notify('Não foi possível tentar de novo', errorMessage(e)),
  });

  const remove = async () => {
    if (!song.data) return;
    if (!(await confirm('Excluir música?', `“${song.data.title}” e todas as faixas serão apagadas.`, 'Excluir', true))) return;
    try {
      await api.deleteSong(song.data.id);
      deleteSongCache(song.data.id);
      qc.setQueryData<Song[]>(['songs'], (old) => (old ?? []).filter((s) => s.id !== id));
      router.back();
    } catch (e) {
      notify('Não foi possível excluir', errorMessage(e));
    }
  };

  if (song.isLoading) return <Loading />;
  if (song.isError || !song.data) {
    return (
      <Screen>
        <EmptyState icon="alert-circle" title="Música não encontrada" text={errorMessage(song.error)}>
          <Button title="Voltar" variant="secondary" onPress={() => router.back()} />
        </EmptyState>
      </Screen>
    );
  }
  const s = song.data;
  const header = <SongHeader song={s} />;

  return (
    <Screen image={s.thumbnail || undefined}>
      <Stack.Screen
        options={{
          title: '',
          headerRight: () => (
            <View style={{ flexDirection: 'row', gap: Platform.OS === 'ios' ? 0 : S.sm }}>
              <IconButton icon="create-outline" size={20} bg="transparent" label="Editar informações" onPress={() => setEditing(true)} />
              <IconButton icon="trash-outline" size={20} bg="transparent" label="Excluir música" onPress={remove} />
            </View>
          ),
        }}
      />

      {s.status === 'succeeded' ? (
        <Mixer key={s.id} song={s} header={header} />
      ) : (
        <ScrollView contentContainerStyle={{ paddingHorizontal: S.lg, paddingBottom: S.xxl, gap: S.xl, width: '100%', maxWidth: 720, alignSelf: 'center' }}>
          {header}
          {s.status === 'failed' ? (
            <View style={styles.failed}>
              <Ionicons name="alert-circle" size={32} color={C.danger} />
              <T variant="h2">Não deu certo</T>
              <T variant="dim" style={{ textAlign: 'center' }}>
                {s.error || 'A separação falhou.'}
              </T>
              <Button title="Tentar novamente" icon="refresh" variant="light" onPress={() => retry.mutate()} loading={retry.isPending} />
            </View>
          ) : (
            <ProcessingView song={s} />
          )}
        </ScrollView>
      )}

      <EditSheet song={s} visible={editing} onClose={() => setEditing(false)} />
    </Screen>
  );
}

function SongHeader({ song }: { song: Song }) {
  const insets = useSafeAreaInsets();
  const desktop = useDesktop();
  const facts = [song.key ? `Tom ${song.key}` : '', song.bpm ? `${Math.round(song.bpm)} BPM` : '', song.durationSec ? formatTime(song.durationSec) : ''].filter(Boolean);
  if (desktop) {
    // estilo "página de álbum": capa à esquerda, informações à direita
    return (
      <View style={styles.deskHeader}>
        <View style={styles.artShadow}>
          <Artwork song={song} size={196} radius={R.lg} />
        </View>
        <View style={{ flex: 1, gap: S.sm, justifyContent: 'flex-end' }}>
          <T variant="label">{song.source === 'youtube' ? 'YouTube' : 'Arquivo'} · {song.stems.length || 6} faixas</T>
          <T variant="largeTitle" numberOfLines={2} style={{ fontSize: 40 }}>
            {song.title}
          </T>
          {!!song.artist && <T variant="dim" style={{ fontSize: 17 }}>{song.artist}</T>}
          {facts.length > 0 && (
            <View style={{ flexDirection: 'row', gap: S.sm, marginTop: S.xs }}>
              {facts.map((f) => (
                <Badge key={f} text={f} color="#FFFFFF" />
              ))}
            </View>
          )}
        </View>
      </View>
    );
  }
  return (
    <View style={[styles.header, { paddingTop: insets.top + 56 }]}>
      <View style={styles.artShadow}>
        <Artwork song={song} size={176} radius={R.lg} />
      </View>
      <View style={{ alignItems: 'center', gap: 4 }}>
        <T variant="title" numberOfLines={2} style={{ textAlign: 'center', fontSize: 24 }}>
          {song.title}
        </T>
        {!!song.artist && <T variant="dim" numberOfLines={1}>{song.artist}</T>}
      </View>
      {facts.length > 0 && (
        <View style={{ flexDirection: 'row', gap: S.sm }}>
          {facts.map((f) => (
            <Badge key={f} text={f} color="#FFFFFF" />
          ))}
        </View>
      )}
    </View>
  );
}

function ProcessingView({ song }: { song: Song }) {
  const info = statusInfo(song);
  const steps = [
    ...(song.source === 'youtube' ? [{ key: 'downloading', label: 'Baixando do YouTube' }] : [{ key: 'uploaded', label: 'Arquivo enviado' }]),
    { key: 'processing', label: 'Separando voz, violão, bateria, baixo e teclado' },
    { key: 'succeeded', label: 'Pronto para tocar' },
  ];
  const current = song.status === 'uploaded' ? 'processing' : song.status;
  const currentIdx = steps.findIndex((st) => st.key === current);
  return (
    <View style={styles.processing}>
      <View style={{ gap: S.sm }}>
        <T style={{ fontWeight: '700', fontSize: 17 }}>{song.status === 'downloading' ? 'Baixando do YouTube…' : info.text}</T>
        <ProgressBar value={song.status === 'processing' ? Math.max(0.04, song.progress / 100) : 0.04} color={C.text} height={4} />
        {!!song.detail && !(downloadsHere && song.status === 'downloading') && (
          <T variant="small" style={{ color: C.textDim }}>
            {song.detail}
          </T>
        )}
      </View>
      <View style={{ gap: S.md }}>
        {steps.map((st, i) => {
          const done = i < currentIdx || (st.key === 'uploaded' && currentIdx > 0);
          const active = i === currentIdx;
          return (
            <View key={st.key} style={styles.step}>
              <Ionicons
                name={done ? 'checkmark-circle' : active ? 'radio-button-on' : 'ellipse-outline'}
                size={20}
                color={done ? C.success : active ? C.text : C.textMute}
              />
              <T style={{ color: done || active ? C.text : C.textMute, flex: 1 }}>{st.label}</T>
            </View>
          );
        })}
      </View>
      <T variant="small" style={{ color: C.textMute }}>
        Pode sair desta tela: a música aparece pronta na biblioteca.
      </T>
    </View>
  );
}

function EditSheet({ song, visible, onClose }: { song: Song; visible: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const [title, setTitle] = useState(song.title);
  const [artist, setArtist] = useState(song.artist);
  const [bpm, setBpm] = useState(song.bpm ? String(Math.round(song.bpm)) : '');
  const save = useMutation({
    mutationFn: () =>
      api.updateSong(song.id, { title: title.trim(), artist: artist.trim(), bpm: bpm ? Number(bpm.replace(',', '.')) || 0 : 0 }),
    onSuccess: (s) => {
      qc.setQueryData(['song', song.id], s);
      qc.invalidateQueries({ queryKey: ['songs'] });
      onClose();
    },
    onError: (e) => notify('Não foi possível salvar', errorMessage(e)),
  });
  return (
    <Sheet visible={visible} onClose={onClose} title="Editar informações">
      <Field label="Título" value={title} onChangeText={setTitle} />
      <Field label="Artista" value={artist} onChangeText={setArtist} />
      <Field label="BPM original (opcional)" value={bpm} onChangeText={setBpm} keyboardType="numeric" placeholder="ex.: 72" />
      <Button title="Salvar" variant="light" onPress={() => save.mutate()} loading={save.isPending} disabled={!title.trim()} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  header: { alignItems: 'center', gap: S.lg, paddingBottom: S.xs },
  deskHeader: { flexDirection: 'row', alignItems: 'flex-end', gap: S.xl, paddingTop: 72, paddingBottom: S.sm },
  artShadow: {
    borderRadius: R.lg,
    shadowColor: '#000',
    shadowOpacity: 0.5,
    shadowRadius: 30,
    shadowOffset: { width: 0, height: 16 },
    elevation: 12,
  },
  processing: { backgroundColor: C.surface, borderRadius: R.lg, padding: S.xl - 4, gap: S.xl },
  step: { flexDirection: 'row', alignItems: 'center', gap: S.md },
  failed: { alignItems: 'center', gap: S.md, padding: S.xl, backgroundColor: C.surface, borderRadius: R.lg },
});
