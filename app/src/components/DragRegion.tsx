import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { isDesktopShell } from '@/lib/platform';

/**
 * Área por onde se arrasta a janela no app do Mac (a barra de título nativa fica oculta).
 * O preload do Electron aplica `-webkit-app-region: drag` em `[data-drag]`.
 *
 * Importante: o Chromium resolve as áreas de arrastar na ordem do documento, e a que vem
 * depois prevalece. Por isso esta área precisa vir ANTES dos botões que ficam por cima
 * dela; assim o `no-drag` dos botões ganha e eles continuam clicáveis.
 */
export function DragRegion({ style }: { style?: StyleProp<ViewStyle> }) {
  if (!isDesktopShell) return null;
  // dataSet é do react-native-web (vira o atributo data-drag no HTML)
  const web = { dataSet: { drag: '1' } } as object;
  return <View {...web} pointerEvents="none" style={[styles.region, style]} />;
}

const styles = StyleSheet.create({
  region: { position: 'absolute', top: 0, left: 0, right: 0, height: 52 },
});
