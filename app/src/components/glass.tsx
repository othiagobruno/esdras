import { BlurView } from 'expo-blur';
import { GlassView, isGlassEffectAPIAvailable, isLiquidGlassAvailable } from 'expo-glass-effect';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import type { ReactNode } from 'react';
import { Platform, StyleSheet, View, type StyleProp, type ViewProps, type ViewStyle } from 'react-native';

import { C, R } from '@/constants/theme';

function liquidAvailable() {
  if (Platform.OS !== 'ios') return false;
  try {
    return isLiquidGlassAvailable() && isGlassEffectAPIAvailable();
  } catch {
    return false;
  }
}

/** iOS 26+: Liquid Glass nativo. Nos outros: blur (iOS antigo/web/Mac) ou superfície translúcida (Android). */
export const LIQUID_GLASS = liquidAvailable();

export function Glass({
  children,
  style,
  radius = R.xl,
  interactive,
  tint,
  clear,
  ...rest
}: {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
  radius?: number;
  interactive?: boolean;
  /** cor de destaque do vidro (ex.: botão ativo) */
  tint?: string;
  /** vidro mais transparente */
  clear?: boolean;
} & Omit<ViewProps, 'style'>) {
  const shape = { borderRadius: radius, overflow: 'hidden' as const };
  if (LIQUID_GLASS) {
    return (
      <GlassView
        glassEffectStyle={clear ? 'clear' : 'regular'}
        isInteractive={interactive}
        tintColor={tint}
        colorScheme="dark"
        style={[shape, style]}
        {...rest}>
        {children}
      </GlassView>
    );
  }
  if (Platform.OS === 'android') {
    return (
      <View style={[shape, styles.fallback, { backgroundColor: tint ?? 'rgba(30,30,40,0.94)' }, style]} {...rest}>
        {children}
      </View>
    );
  }
  return (
    <BlurView
      intensity={clear ? 25 : 45}
      tint="dark"
      style={[shape, styles.fallback, { backgroundColor: tint ?? (clear ? 'rgba(255,255,255,0.04)' : 'rgba(40,40,52,0.45)') }, style]}
      {...rest}>
      {children}
    </BlurView>
  );
}

/** Fundo das telas: preto com um brilho violeta suave no topo. */
export function Backdrop({ image }: { image?: string }) {
  return (
    <View style={[StyleSheet.absoluteFill, { overflow: 'hidden' }]} pointerEvents="none">
      <View style={[StyleSheet.absoluteFill, { backgroundColor: C.bg }]} />
      {image ? (
        <>
          <View style={[styles.art, { overflow: 'hidden' }]}>
            <Image source={image} style={StyleSheet.absoluteFill} contentFit="cover" blurRadius={60} />
          </View>
          <LinearGradient colors={['rgba(6,6,9,0.25)', 'rgba(6,6,9,0.75)', C.bg]} locations={[0, 0.55, 1]} style={styles.art} />
        </>
      ) : (
        <LinearGradient colors={['rgba(124,92,255,0.22)', 'rgba(124,92,255,0.06)', 'transparent']} locations={[0, 0.35, 0.7]} style={styles.glow} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  fallback: { borderWidth: StyleSheet.hairlineWidth, borderColor: C.borderStrong },
  art: { position: 'absolute', top: -40, left: -40, right: -40, height: 640, opacity: 0.9 },
  glow: { position: 'absolute', top: 0, left: 0, right: 0, height: 420 },
});
