import Ionicons from '@expo/vector-icons/Ionicons';
import { useQueryClient } from '@tanstack/react-query';
import * as Clipboard from 'expo-clipboard';
import * as DocumentPicker from 'expo-document-picker';
import { router } from 'expo-router';
import { useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';

import { Button, Card, Field, LargeTitle, ProgressBar, Screen, T, useTabBarSpace } from '@/components/ui';
import { C, R, S } from '@/constants/theme';
import { api, errorMessage } from '@/lib/api';
import { notify } from '@/lib/dialog';
import { formatBytes } from '@/lib/music';
import { STEM_ORDER, stemMeta } from '@/lib/stems';

const MAX_MB = 60;
const YT_RE = /^(https?:\/\/)?((www|m|music)\.)?(youtube\.com|youtu\.be)\//i;

type Picked = { uri: string; name: string; mimeType?: string; size?: number; file?: Blob };

export default function AddScreen() {
  const qc = useQueryClient();
  const bottom = useTabBarSpace();
  const [link, setLink] = useState('');
  const [picked, setPicked] = useState<Picked | null>(null);
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('');
  const [progress, setProgress] = useState<number | null>(null);

  const pick = async () => {
    const res = await DocumentPicker.getDocumentAsync({
      type: ['audio/*', 'video/mp4'],
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (res.canceled || !res.assets?.[0]) return;
    const a = res.assets[0];
    if (a.size && a.size > MAX_MB * 1024 * 1024) {
      notify('Arquivo muito grande', `O limite é ${MAX_MB} MB.`);
      return;
    }
    setPicked({ uri: a.uri, name: a.name, mimeType: a.mimeType, size: a.size, file: (a as { file?: Blob }).file });
    setTitle(a.name.replace(/\.[^.]+$/, ''));
  };

  const upload = async () => {
    if (!picked) return;
    setProgress(0);
    try {
      const song = await api.uploadSong(
        picked.uri,
        { filename: picked.name, title: title.trim() || picked.name, artist: artist.trim(), mimeType: picked.mimeType, webFile: picked.file },
        setProgress
      );
      await qc.invalidateQueries({ queryKey: ['songs'] });
      setPicked(null);
      setTitle('');
      setArtist('');
      router.push(`/song/${song.id}`);
    } catch (e) {
      notify('Falha no envio', errorMessage(e));
    } finally {
      setProgress(null);
    }
  };

  const paste = async () => {
    const text = (await Clipboard.getStringAsync()).trim();
    if (text) setLink(text);
  };

  const searchLink = () => {
    const url = link.trim();
    if (!YT_RE.test(url)) {
      notify('Link inválido', 'Cole um link do YouTube ou YouTube Music (música, vídeo, álbum ou playlist).');
      return;
    }
    router.push({ pathname: '/youtube', params: { url } });
  };

  return (
    <Screen>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={[styles.container, { paddingBottom: bottom }]}
          keyboardShouldPersistTaps="handled">
          <LargeTitle inScroll title="Adicionar" subtitle="Separe qualquer música em 6 faixas" />

          <View style={styles.body}>
            <Card>
              <View style={styles.cardHeader}>
                <View style={[styles.badgeIcon, { backgroundColor: 'rgba(255,59,48,0.16)' }]}>
                  <Ionicons name="logo-youtube" size={22} color={C.youtube} />
                </View>
                <View style={{ flex: 1 }}>
                  <T style={{ fontWeight: '700' }}>YouTube e YouTube Music</T>
                  <T variant="small">Música, vídeo, álbum ou playlist inteira</T>
                </View>
              </View>
              <Field
                icon="link"
                placeholder="Cole o link aqui"
                value={link}
                onChangeText={setLink}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                returnKeyType="search"
                onSubmitEditing={searchLink}
              />
              <View style={styles.row}>
                <Button title="Colar" icon="clipboard-outline" variant="secondary" onPress={paste} style={{ flex: 1 }} />
                <Button title="Buscar" icon="arrow-forward" variant="light" onPress={searchLink} disabled={!link.trim()} style={{ flex: 1 }} />
              </View>
            </Card>

            <Card>
              <View style={styles.cardHeader}>
                <View style={[styles.badgeIcon, { backgroundColor: C.primarySoft }]}>
                  <Ionicons name="folder-open" size={20} color={C.primary} />
                </View>
                <View style={{ flex: 1 }}>
                  <T style={{ fontWeight: '700' }}>Arquivo de áudio</T>
                  <T variant="small">MP3, WAV, M4A, FLAC, OGG ou MP4 · até {MAX_MB} MB</T>
                </View>
              </View>
              {picked ? (
                <>
                  <View style={styles.file}>
                    <Ionicons name="musical-note" size={18} color={C.primary} />
                    <T numberOfLines={1} style={{ flex: 1 }}>
                      {picked.name}
                    </T>
                    {picked.size ? <T variant="small">{formatBytes(picked.size)}</T> : null}
                  </View>
                  <Field label="Título" value={title} onChangeText={setTitle} placeholder="Nome da música" />
                  <Field label="Artista (opcional)" value={artist} onChangeText={setArtist} placeholder="Artista ou banda" />
                  {progress !== null && (
                    <View style={{ gap: S.xs }}>
                      <ProgressBar value={progress} />
                      <T variant="small">{progress < 1 ? `Enviando… ${Math.round(progress * 100)}%` : 'Iniciando a separação…'}</T>
                    </View>
                  )}
                  <View style={styles.row}>
                    <Button title="Trocar" variant="secondary" onPress={pick} disabled={progress !== null} style={{ flex: 1 }} />
                    <Button title="Separar faixas" icon="sparkles" onPress={upload} loading={progress !== null} style={{ flex: 2 }} />
                  </View>
                </>
              ) : (
                <Pressable onPress={pick} style={({ pressed }) => [styles.drop, pressed && { opacity: 0.7 }]} accessibilityRole="button">
                  <Ionicons name="cloud-upload-outline" size={26} color={C.textDim} />
                  <T variant="dim">Escolher arquivo</T>
                </Pressable>
              )}
            </Card>

            <View style={styles.stems}>
              {STEM_ORDER.map((n) => {
                const m = stemMeta(n);
                return (
                  <View key={n} style={styles.stemChip}>
                    <Ionicons name={m.icon} size={13} color={C.text} />
                    <T variant="small" style={{ color: C.text }}>
                      {m.label}
                    </T>
                  </View>
                );
              })}
            </View>
            <T variant="small" style={{ textAlign: 'center', color: C.textMute, paddingHorizontal: S.lg }}>
              Leva de 1 a 3 minutos. Use apenas músicas que você tem direito de usar.
            </T>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { maxWidth: 680, width: '100%', alignSelf: 'center' },
  body: { paddingHorizontal: S.lg, gap: S.lg },
  cardHeader: { flexDirection: 'row', alignItems: 'center', gap: S.md },
  badgeIcon: { width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  row: { flexDirection: 'row', gap: S.sm },
  file: { flexDirection: 'row', alignItems: 'center', gap: S.sm, backgroundColor: C.surface2, padding: S.md, borderRadius: R.md },
  drop: {
    height: 110,
    borderRadius: R.md,
    borderWidth: 1.5,
    borderStyle: 'dashed',
    borderColor: C.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    gap: S.sm,
  },
  stems: { flexDirection: 'row', flexWrap: 'wrap', gap: S.sm, justifyContent: 'center', marginTop: S.sm },
  stemChip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, height: 28, borderRadius: 99, backgroundColor: C.surface },
});
