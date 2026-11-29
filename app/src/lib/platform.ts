import { Platform, useWindowDimensions, type PressableStateCallbackType } from 'react-native';

/** Rodando dentro do app do Mac (Electron expõe window.esdrasDesktop no preload). */
export const isDesktopShell =
  Platform.OS === 'web' && typeof window !== 'undefined' && !!(window as { esdrasDesktop?: unknown }).esdrasDesktop;

export const SIDEBAR_WIDTH = 252;

/** Layout de desktop (barra lateral) no Mac/web com janela larga. */
export function useDesktop() {
  const { width } = useWindowDimensions();
  return Platform.OS === 'web' && width >= 860;
}

/** O react-native-web informa `hovered` no estado do Pressable. */
export function isHovered(state: PressableStateCallbackType) {
  return !!(state as PressableStateCallbackType & { hovered?: boolean }).hovered;
}

if (isDesktopShell && typeof document !== 'undefined') {
  document.documentElement.classList.add('desktop');
}
