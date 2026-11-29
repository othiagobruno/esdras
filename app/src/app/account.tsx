import Ionicons from '@expo/vector-icons/Ionicons';
import { useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Button, Field, Screen, T } from '@/components/ui';
import { C, R, S } from '@/constants/theme';
import { api, errorMessage } from '@/lib/api';
import { notify } from '@/lib/dialog';
import { useSession } from '@/lib/session';

type Mode = 'signin' | 'signup';

/** Entrar ou criar conta com e-mail e senha (Firebase). A biblioteca deste aparelho vai junto. */
export default function AccountScreen() {
  const { login, user } = useSession();
  const qc = useQueryClient();
  const insets = useSafeAreaInsets();
  const [mode, setMode] = useState<Mode>('signup');
  const [name, setName] = useState(user?.name && user.name !== 'Músico' ? user.name : '');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const valid = /\S+@\S+\.\S+/.test(email.trim()) && password.length >= 6;

  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setError('');
    try {
      const u = await login(email.trim(), password, mode, mode === 'signup' ? name.trim() : undefined);
      await qc.invalidateQueries();
      if (router.canGoBack()) router.back();
      else router.replace('/');
      notify(mode === 'signup' ? 'Conta criada' : 'Bem-vindo de volta', `Sua biblioteca agora está salva em ${u.email}.`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const forgot = async () => {
    if (!/\S+@\S+\.\S+/.test(email.trim())) {
      setError('Digite seu e-mail acima para receber o link de redefinição.');
      return;
    }
    try {
      await api.resetPassword(email.trim());
      notify('Verifique seu e-mail', `Se existir uma conta para ${email.trim()}, enviamos um link para criar uma nova senha.`);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <Screen>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView
          contentContainerStyle={[styles.container, { paddingTop: Platform.OS === 'ios' ? 64 : insets.top + 64, paddingBottom: insets.bottom + S.xl }]}
          keyboardShouldPersistTaps="handled">
          <View style={styles.hero}>
            <View style={styles.icon}>
              <Ionicons name="person-circle" size={44} color={C.primary} />
            </View>
            <T variant="title" style={{ textAlign: 'center' }}>
              {mode === 'signup' ? 'Salve sua biblioteca' : 'Entrar na sua conta'}
            </T>
            <T variant="dim" style={{ textAlign: 'center', lineHeight: 21 }}>
              Suas músicas e playlists importadas ficam na sua conta e aparecem em qualquer aparelho, inclusive no Mac.
            </T>
          </View>

          <View style={styles.segment}>
            {(['signup', 'signin'] as Mode[]).map((m) => (
              <Pressable
                key={m}
                onPress={() => {
                  setMode(m);
                  setError('');
                }}
                accessibilityRole="tab"
                accessibilityState={{ selected: mode === m }}
                style={[styles.segItem, mode === m && styles.segOn]}>
                <T style={{ fontWeight: '600', color: mode === m ? '#0B0B10' : C.textDim }}>{m === 'signup' ? 'Criar conta' : 'Entrar'}</T>
              </Pressable>
            ))}
          </View>

          <View style={{ gap: S.md }}>
            {mode === 'signup' && <Field icon="person-outline" placeholder="Seu nome" value={name} onChangeText={setName} autoComplete="name" textContentType="name" />}
            <Field
              icon="mail-outline"
              placeholder="E-mail"
              value={email}
              onChangeText={setEmail}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              autoComplete="email"
              textContentType="emailAddress"
            />
            <Field
              icon="lock-closed-outline"
              placeholder={mode === 'signup' ? 'Senha (mín. 6 caracteres)' : 'Senha'}
              value={password}
              onChangeText={setPassword}
              secureTextEntry
              autoComplete="current-password"
              textContentType="password"
              returnKeyType="go"
              onSubmitEditing={submit}
            />
            {!!error && (
              <View style={styles.error}>
                <Ionicons name="alert-circle" size={16} color={C.danger} />
                <T variant="small" style={{ color: C.text, flex: 1 }}>
                  {error}
                </T>
              </View>
            )}
            <Button title={mode === 'signup' ? 'Criar conta' : 'Entrar'} variant="light" onPress={submit} loading={busy} disabled={!valid} />
            {mode === 'signin' && <Button title="Esqueci minha senha" variant="ghost" small onPress={forgot} />}
          </View>

          <T variant="small" style={{ textAlign: 'center', color: C.textMute }}>
            As músicas que já estão neste aparelho vão para a conta.
          </T>
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { paddingHorizontal: S.xl, gap: S.xl, width: '100%', maxWidth: 460, alignSelf: 'center' },
  hero: { alignItems: 'center', gap: S.sm },
  icon: { width: 76, height: 76, borderRadius: 38, backgroundColor: C.primarySoft, alignItems: 'center', justifyContent: 'center', marginBottom: S.xs },
  segment: { flexDirection: 'row', backgroundColor: C.surface2, borderRadius: R.pill, padding: 4 },
  segItem: { flex: 1, height: 38, borderRadius: R.pill, alignItems: 'center', justifyContent: 'center' },
  segOn: { backgroundColor: C.text },
  error: { flexDirection: 'row', alignItems: 'center', gap: S.sm, backgroundColor: 'rgba(255,90,95,0.14)', padding: S.md, borderRadius: R.md },
});
