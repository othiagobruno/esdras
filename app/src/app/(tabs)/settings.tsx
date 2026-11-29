import { useQueryClient } from '@tanstack/react-query';
import Constants from 'expo-constants';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';

import { Button, Field, LargeTitle, ListRow, Screen, Section, useTabBarSpace } from '@/components/ui';
import { S } from '@/constants/theme';
import { api, errorMessage, type User } from '@/lib/api';
import { cacheSizeBytes, canCache, clearAllCache } from '@/lib/cache';
import { confirm, notify } from '@/lib/dialog';
import { formatBytes } from '@/lib/music';
import { useSession } from '@/lib/session';

export default function SettingsScreen() {
  const { user, setUser, resetDevice, logout } = useSession();
  const qc = useQueryClient();
  const bottom = useTabBarSpace();
  const [cache, setCache] = useState(0);

  useFocusEffect(
    useCallback(() => {
      setCache(cacheSizeBytes());
    }, [])
  );


  const clearCache = async () => {
    if (cache === 0) return;
    if (await confirm('Limpar downloads?', 'As faixas baixadas neste aparelho serão apagadas. Elas continuam no servidor e serão baixadas de novo quando você abrir a música.', 'Limpar')) {
      clearAllCache();
      setCache(cacheSizeBytes());
    }
  };

  const reset = async () => {
    if (
      !(await confirm(
        'Apagar todos os dados?',
        user?.email
          ? 'Todas as músicas da conta serão excluídas do servidor e este aparelho sairá da conta. Isso não pode ser desfeito.'
          : 'Todas as suas músicas e faixas separadas serão excluídas do servidor e deste aparelho. Isso não pode ser desfeito.',
        'Apagar tudo',
        true
      ))
    )
      return;
    try {
      await resetDevice();
      qc.clear();
    } catch (e) {
      notify('Não foi possível apagar', errorMessage(e));
    }
  };

  const signOut = async () => {
    if (!(await confirm('Sair da conta?', 'Suas músicas continuam salvas na conta. Este aparelho volta a ficar sem conta, com a biblioteca vazia.', 'Sair'))) return;
    try {
      await logout();
      qc.clear();
    } catch (e) {
      notify('Não foi possível sair', errorMessage(e));
    }
  };

  return (
    <Screen>
      <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={[styles.container, { paddingBottom: bottom }]}>
        <LargeTitle inScroll title="Ajustes" />
        <View style={styles.body}>
          {user?.email ? (
            <Section title="Conta" footer="Sua biblioteca fica salva nesta conta e aparece em qualquer aparelho em que você entrar.">
              <ListRow icon="person-circle-outline" title={user.email} />
              <ListRow icon="log-out-outline" title="Sair da conta" onPress={signOut} last />
            </Section>
          ) : (
            <Section title="Conta" footer="Sem conta, suas músicas ficam só neste aparelho.">
              <ListRow icon="person-add-outline" title="Entrar ou criar conta" onPress={() => router.push('/account')} last />
            </Section>
          )}

          <Section title="Perfil">
            {/* key: recomeça o campo quando muda o usuário (login/logout) */}
            <NameEditor key={`${user?.id}:${user?.name}`} initial={user?.name ?? ''} onSaved={setUser} />
          </Section>

          {canCache && (
            <Section title="Armazenamento">
              <ListRow icon="download-outline" title="Faixas baixadas" value={formatBytes(cache)} />
              <ListRow icon="trash-outline" title="Limpar downloads" onPress={clearCache} last />
            </Section>
          )}

          <Section
            title="Sobre"
            footer="Separação com Demucs (htdemucs_6s). Tom com Rubber Band no servidor; andamento com correção de tom no aparelho. Importe apenas conteúdo que você tem direito de usar.">
            <ListRow icon="information-circle-outline" title="Versão" value={Constants.expoConfig?.version ?? '1.0.0'} last />
          </Section>

          <Section>
            <ListRow icon="warning-outline" title="Apagar todos os meus dados" danger onPress={reset} last />
          </Section>
        </View>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { maxWidth: 680, width: '100%', alignSelf: 'center' },
  body: { paddingHorizontal: S.lg, gap: S.xl },
});

function NameEditor({ initial, onSaved }: { initial: string; onSaved: (u: User) => void }) {
  const [name, setName] = useState(initial);
  const [saving, setSaving] = useState(false);
  const dirty = !!name.trim() && name.trim() !== initial;
  const save = async () => {
    setSaving(true);
    try {
      const r = await api.updateMe({ name: name.trim() });
      onSaved(r.user);
      notify('Nome atualizado');
    } catch (e) {
      notify('Não foi possível salvar', errorMessage(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <View style={{ padding: S.md, gap: S.sm }}>
      <Field icon="person-outline" value={name} onChangeText={setName} placeholder="Seu nome" />
      {dirty && <Button title="Salvar nome" small variant="light" onPress={save} loading={saving} />}
    </View>
  );
}
