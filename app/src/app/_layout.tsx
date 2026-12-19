import '@/global.css';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DarkTheme, Stack, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { DragRegion } from '@/components/DragRegion';
import { MacDownloader } from '@/components/MacDownloader';
import { MacSeparator } from '@/components/MacSeparator';
import { Sidebar } from '@/components/Sidebar';
import { Button, EmptyState, Loading } from '@/components/ui';
import { C } from '@/constants/theme';
import { downloadsHere, isDesktopShell, separatesHere, useDesktop } from '@/lib/platform';
import { SessionProvider, useSession } from '@/lib/session';

SplashScreen.preventAutoHideAsync().catch(() => {});

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, staleTime: 5_000 } },
});

const theme = {
  ...DarkTheme,
  colors: { ...DarkTheme.colors, background: C.bg, card: C.bg, primary: C.primary, text: C.text, border: C.border },
};

function Gate() {
  const { status, error, retry } = useSession();
  const desktop = useDesktop();

  useEffect(() => {
    if (status !== 'loading') SplashScreen.hideAsync().catch(() => {});
  }, [status]);

  if (status === 'loading') return <Loading text="Conectando ao Esdras…" />;
  if (status === 'error') {
    return (
      <View style={{ flex: 1, backgroundColor: C.bg }}>
        <EmptyState icon="cloud-offline" title="Sem conexão" text={error}>
          <Button title="Tentar novamente" icon="refresh" onPress={retry} />
        </EmptyState>
      </View>
    );
  }

  const stack = (
    <Stack
      screenOptions={{
        headerTransparent: true,
        headerShadowVisible: false,
        headerTintColor: C.text,
        headerTitleStyle: { fontWeight: '700' },
        contentStyle: { backgroundColor: C.bg },
        headerBackButtonDisplayMode: 'minimal',
      }}>
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      <Stack.Screen name="song/[id]" options={{ title: '' }} />
      <Stack.Screen name="playlist/[id]" options={{ title: '' }} />
      <Stack.Screen name="account" options={{ title: '', presentation: Platform.OS === 'ios' ? 'modal' : 'card' }} />
      <Stack.Screen
        name="youtube"
        options={{
          title: 'YouTube',
          presentation: Platform.OS === 'ios' ? 'modal' : 'card',
          headerTransparent: false,
          headerStyle: { backgroundColor: Platform.OS === 'ios' ? 'transparent' : C.bg },
        }}
      />
    </Stack>
  );
  const workers = (
    <>
      {downloadsHere && <MacDownloader />}
      {separatesHere && <MacSeparator />}
    </>
  );
  if (!desktop)
    return (
      <>
        {workers}
        {stack}
      </>
    );
  // Mac / web largo: barra lateral fixa + conteúdo
  return (
    <View style={{ flex: 1, flexDirection: 'row' }}>
      {workers}
      <Sidebar />
      <View style={{ flex: 1, backgroundColor: C.bg }}>
        <DragRegion />
        {stack}
      </View>
    </View>
  );
}

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider value={theme}>
          <SessionProvider>
            <StatusBar style="light" />
            <View style={styles.root}>
              <View style={styles.frame}>
                <Gate />
              </View>
            </View>
          </SessionProvider>
        </ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  // no Mac o fundo é transparente para a barra lateral mostrar o vidro nativo (vibrancy)
  root: { flex: 1, backgroundColor: isDesktopShell ? 'transparent' : C.bg, alignItems: 'center' },
  // no Mac/web, limita a largura para a leitura ficar confortável
  frame: { flex: 1, width: '100%' },
});
