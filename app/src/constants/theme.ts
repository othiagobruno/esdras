import { Platform } from 'react-native';

/** Paleta escura do Esdras: preto profundo, superfícies translúcidas e um único acento violeta. */
export const C = {
  bg: '#060609',
  bgElevated: '#101016',
  surface: 'rgba(255,255,255,0.055)',
  surface2: 'rgba(255,255,255,0.10)',
  surfaceSolid: '#17171F',
  border: 'rgba(255,255,255,0.08)',
  borderStrong: 'rgba(255,255,255,0.16)',
  text: '#F5F5F7',
  textDim: 'rgba(235,235,245,0.62)',
  textMute: 'rgba(235,235,245,0.34)',
  primary: '#7C5CFF',
  primarySoft: 'rgba(124,92,255,0.18)',
  primaryDim: '#241C47',
  danger: '#FF5A5F',
  success: '#30D158',
  warning: '#FFB340',
  youtube: '#FF3B30',
} as const;

export const S = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;
export const R = { sm: 10, md: 14, lg: 20, xl: 28, pill: 999 } as const;

export const mono = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'ui-monospace, SFMono-Regular, Menlo, monospace' });
/** números com largura fixa (tempo, tom, %), sem cara de "código" */
export const tabular = { fontVariant: ['tabular-nums'] as ('tabular-nums')[] };
