import Ionicons from '@expo/vector-icons/Ionicons';
import { Tabs } from 'expo-router';
import { NativeTabs } from 'expo-router/native-tabs';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Glass } from '@/components/glass';
import type { IconName } from '@/components/ui';
import { C } from '@/constants/theme';
import { useDesktop } from '@/lib/platform';

const TABS: { name: string; title: string; sf: string; md: string; icon: IconName; iconActive: IconName }[] = [
  { name: 'index', title: 'Biblioteca', sf: 'music.note.list', md: 'library_music', icon: 'albums-outline', iconActive: 'albums' },
  { name: 'add', title: 'Adicionar', sf: 'plus.circle', md: 'add_circle', icon: 'add-circle-outline', iconActive: 'add-circle' },
  { name: 'settings', title: 'Ajustes', sf: 'gearshape', md: 'settings', icon: 'settings-outline', iconActive: 'settings' },
];

export default function TabsLayout() {
  if (Platform.OS === 'web') return <WebTabs />;
  // iOS/Android: barra de abas nativa (Liquid Glass no iOS 26+)
  return (
    <NativeTabs
      tintColor={C.text}
      minimizeBehavior="onScrollDown"
      {...(Platform.OS === 'android' ? { backgroundColor: C.bgElevated, indicatorColor: C.primarySoft } : {})}>
      {TABS.map((t) => (
        <NativeTabs.Trigger key={t.name} name={t.name}>
          <NativeTabs.Trigger.Label>{t.title}</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon sf={t.sf as never} md={t.md as never} />
        </NativeTabs.Trigger>
      ))}
    </NativeTabs>
  );
}

/** Web / Mac: abas em JS com uma barra flutuante de vidro. */
function WebTabs() {
  const desktop = useDesktop();
  return (
    <Tabs
      screenOptions={{ headerShown: false, sceneStyle: { backgroundColor: C.bg }, animation: 'none' }}
      tabBar={({ state, navigateToTab }) =>
        desktop ? null : (
        <FloatingTabBar
          index={state.index}
          onPress={(name) => {
            const r = state.routes.find((x) => x.name === name);
            if (r) navigateToTab(r.key);
          }}
        />
        )
      }>
      {TABS.map((t) => (
        <Tabs.Screen key={t.name} name={t.name} options={{ title: t.title }} />
      ))}
    </Tabs>
  );
}

function FloatingTabBar({ index, onPress }: { index: number; onPress: (name: string) => void }) {
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.barWrap, { bottom: insets.bottom + 16 }]} pointerEvents="box-none">
      <Glass radius={999} style={styles.bar}>
        {TABS.map((t, i) => {
          const on = i === index;
          return (
            <Pressable
              key={t.name}
              onPress={() => onPress(t.name)}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              style={[styles.item, on && styles.itemOn]}>
              <Ionicons name={on ? t.iconActive : t.icon} size={20} color={on ? C.text : C.textDim} />
              <Text style={[styles.label, { color: on ? C.text : C.textDim }]}>{t.title}</Text>
            </Pressable>
          );
        })}
      </Glass>
    </View>
  );
}

const styles = StyleSheet.create({
  barWrap: { position: 'absolute', left: 0, right: 0, alignItems: 'center' },
  bar: { flexDirection: 'row', padding: 5, gap: 2 },
  item: { flexDirection: 'row', alignItems: 'center', gap: 7, height: 42, paddingHorizontal: 18, borderRadius: 999 },
  itemOn: { backgroundColor: 'rgba(255,255,255,0.12)' },
  label: { fontSize: 14, fontWeight: '600' },
});
