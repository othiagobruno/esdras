import { Platform, useWindowDimensions, type PressableStateCallbackType } from 'react-native';

type DesktopBridge = {
  /** Baixa o áudio de um vídeo pela conexão deste Mac (versões antigas do app não têm). */
  youtubeDownload?: (id: string) => Promise<
    { ok: true; ext: string; data: Uint8Array<ArrayBuffer> } | { ok: false; message: string; permanent: boolean }
  >;
  youtubeResolve?: (url: string) => Promise<{ ok: true; result: unknown } | { ok: false; message: string }>;
  /** Este app traz o separador de faixas na GPU (desktop/separator). */
  separator?: boolean;
  /** Evita que o macOS adormeça o app no meio de uma separação. */
  keepAwake?: (on: boolean) => void;
};

/** Ponte com o app do Mac (Electron expõe window.esdrasDesktop no preload). */
export const desktopBridge: DesktopBridge | undefined =
  Platform.OS === 'web' && typeof window !== 'undefined' ? (window as { esdrasDesktop?: DesktopBridge }).esdrasDesktop : undefined;

/** Rodando dentro do app do Mac. */
export const isDesktopShell = !!desktopBridge;

/** Este aparelho baixa do YouTube sozinho, sem depender do servidor. */
export const downloadsHere = !!desktopBridge?.youtubeDownload;

/** Este aparelho separa as faixas sozinho; o servidor fica de reserva. */
export const separatesHere = !!desktopBridge?.separator;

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
