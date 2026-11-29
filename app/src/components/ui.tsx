import Ionicons from '@expo/vector-icons/Ionicons';
import type { ComponentProps, ReactNode } from 'react';
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type PressableProps,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C, R, S } from '@/constants/theme';
import { isHovered, useDesktop } from '@/lib/platform';

import { Backdrop, Glass } from './glass';

export type IconName = ComponentProps<typeof Ionicons>['name'];

export function T({
  children,
  style,
  variant = 'body',
  numberOfLines,
}: {
  children: ReactNode;
  style?: StyleProp<TextStyle>;
  variant?: 'largeTitle' | 'title' | 'h2' | 'body' | 'dim' | 'small' | 'label';
  numberOfLines?: number;
}) {
  return (
    <Text numberOfLines={numberOfLines} style={[styles.text, textVariants[variant], style]}>
      {children}
    </Text>
  );
}

const textVariants = StyleSheet.create({
  largeTitle: { fontSize: 34, fontWeight: '800', letterSpacing: -0.8 },
  title: { fontSize: 26, fontWeight: '800', letterSpacing: -0.5 },
  h2: { fontSize: 19, fontWeight: '700', letterSpacing: -0.2 },
  body: { fontSize: 16 },
  dim: { fontSize: 15, color: C.textDim },
  small: { fontSize: 13, color: C.textDim },
  label: { fontSize: 13, fontWeight: '600', color: C.textDim, letterSpacing: 0.2 },
});

/** Espaço no fim das listas das abas para não ficar sob a barra flutuante. */
export function useTabBarSpace() {
  const insets = useSafeAreaInsets();
  const desktop = useDesktop();
  return Platform.OS === 'web' && !desktop ? insets.bottom + 110 : S.xxl;
}

/** Fundo padrão das telas. */
export function Screen({ children, image, style }: { children: ReactNode; image?: string; style?: StyleProp<ViewStyle> }) {
  return (
    <View style={[{ flex: 1, backgroundColor: C.bg }, style]}>
      <Backdrop image={image} />
      {children}
    </View>
  );
}

/** Título grande no topo das abas (estilo iOS), com ações à direita. */
export function LargeTitle({ title, subtitle, right, inScroll }: { title: string; subtitle?: string; right?: ReactNode; inScroll?: boolean }) {
  const insets = useSafeAreaInsets();
  // dentro de ScrollView com contentInsetAdjustmentBehavior="automatic" o iOS já desconta a área segura
  const top = inScroll && Platform.OS === 'ios' ? 0 : insets.top;
  return (
    <View style={[styles.largeTitle, { paddingTop: top + (Platform.OS === 'web' ? S.xl : S.md) }]}>
      <View style={{ flex: 1 }}>
        <T variant="largeTitle">{title}</T>
        {!!subtitle && <T variant="dim">{subtitle}</T>}
      </View>
      {right}
    </View>
  );
}

export function Button({
  title,
  onPress,
  icon,
  variant = 'primary',
  loading,
  disabled,
  style,
  small,
}: {
  title: string;
  onPress?: () => void;
  icon?: IconName;
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'light';
  loading?: boolean;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
  small?: boolean;
}) {
  const bg = { primary: C.primary, secondary: C.surface2, ghost: 'transparent', danger: 'rgba(255,90,95,0.14)', light: C.text }[variant];
  const fg = { primary: '#fff', secondary: C.text, ghost: C.primary, danger: C.danger, light: '#0B0B10' }[variant];
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={disabled || loading}
      style={({ pressed }) => [
        styles.button,
        small && styles.buttonSmall,
        { backgroundColor: bg, opacity: disabled ? 0.4 : pressed ? 0.75 : 1, transform: [{ scale: pressed ? 0.98 : 1 }] },
        style,
      ]}>
      {loading ? (
        <ActivityIndicator color={fg} />
      ) : (
        <>
          {icon && <Ionicons name={icon} size={small ? 16 : 18} color={fg} />}
          <Text style={[styles.buttonText, small && { fontSize: 14 }, { color: fg }]}>{title}</Text>
        </>
      )}
    </Pressable>
  );
}

export function IconButton({
  icon,
  onPress,
  size = 22,
  color = C.text,
  bg = C.surface2,
  active,
  activeColor = C.primary,
  label,
  style,
  disabled,
  glass,
  ...rest
}: {
  icon: IconName;
  onPress?: () => void;
  size?: number;
  color?: string;
  bg?: string;
  active?: boolean;
  activeColor?: string;
  label?: string;
  style?: StyleProp<ViewStyle>;
  disabled?: boolean;
  /** botão de vidro (Liquid Glass no iOS) */
  glass?: boolean;
} & Omit<PressableProps, 'style' | 'children'>) {
  const dim = size + 22;
  const iconEl = <Ionicons name={icon} size={size} color={active ? '#fff' : color} />;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      disabled={disabled}
      hitSlop={6}
      style={({ pressed }) => [{ opacity: disabled ? 0.35 : pressed ? 0.7 : 1, transform: [{ scale: pressed ? 0.94 : 1 }] }, style]}
      {...rest}>
      {glass ? (
        <Glass radius={dim / 2} interactive tint={active ? activeColor : undefined} style={[styles.iconButton, { width: dim, height: dim }]}>
          {iconEl}
        </Glass>
      ) : (
        <View style={[styles.iconButton, { width: dim, height: dim, backgroundColor: active ? activeColor : bg }]}>{iconEl}</View>
      )}
    </Pressable>
  );
}

/** Botão em pílula (presets, atalhos). */
export function Pill({
  label,
  onPress,
  icon,
  color,
  active,
  disabled,
  style,
}: {
  label: string;
  onPress?: () => void;
  icon?: IconName;
  color?: string;
  active?: boolean;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      style={(st) => [
        styles.pill,
        isHovered(st) && !active && { backgroundColor: 'rgba(255,255,255,0.16)' },
        active && { backgroundColor: color ?? C.text },
        { opacity: disabled ? 0.35 : st.pressed ? 0.7 : 1 },
        style,
      ]}>
      {!!color && !active && <View style={[styles.dot, { backgroundColor: color }]} />}
      {icon && <Ionicons name={icon} size={15} color={active ? '#0B0B10' : C.text} />}
      <Text style={[styles.pillText, active && { color: '#0B0B10' }]}>{label}</Text>
    </Pressable>
  );
}

export function Field(props: TextInputProps & { label?: string; icon?: IconName }) {
  const { label, style, icon, ...rest } = props;
  return (
    <View style={{ gap: S.sm }}>
      {label && <T variant="label">{label}</T>}
      <View style={styles.inputWrap}>
        {icon && <Ionicons name={icon} size={18} color={C.textMute} />}
        <TextInput placeholderTextColor={C.textMute} style={[styles.input, style]} {...rest} />
      </View>
    </View>
  );
}

export function Card({ children, style, glass }: { children: ReactNode; style?: StyleProp<ViewStyle>; glass?: boolean }) {
  if (glass) return <Glass radius={R.lg} style={[styles.cardInner, style]}>{children}</Glass>;
  return <View style={[styles.card, style]}>{children}</View>;
}

/** Linha de lista agrupada (Ajustes). */
export function ListRow({
  icon,
  iconColor = '#FFFFFF',
  title,
  value,
  onPress,
  danger,
  last,
}: {
  icon?: IconName;
  iconColor?: string;
  title: string;
  value?: string;
  onPress?: () => void;
  danger?: boolean;
  last?: boolean;
}) {
  return (
    <Pressable onPress={onPress} disabled={!onPress} style={({ pressed }) => [styles.listRow, pressed && { backgroundColor: C.surface }]}>
      {icon && (
        <View style={[styles.listIcon, { backgroundColor: (danger ? C.danger : iconColor) + '26' }]}>
          <Ionicons name={icon} size={17} color={danger ? C.danger : iconColor} />
        </View>
      )}
      <View style={[styles.listBody, !last && styles.listDivider]}>
        <T style={{ flex: 1, color: danger ? C.danger : C.text }} numberOfLines={1}>
          {title}
        </T>
        {!!value && (
          <T variant="dim" numberOfLines={1} style={{ flexShrink: 1, maxWidth: '60%' }}>
            {value}
          </T>
        )}
        {onPress && !danger && <Ionicons name="chevron-forward" size={16} color={C.textMute} />}
      </View>
    </Pressable>
  );
}

export function Section({ title, children, footer }: { title?: string; children: ReactNode; footer?: string }) {
  return (
    <View style={{ gap: S.sm }}>
      {!!title && <T variant="label" style={{ paddingHorizontal: S.xs }}>{title}</T>}
      <View style={styles.group}>{children}</View>
      {!!footer && <T variant="small" style={{ paddingHorizontal: S.xs, color: C.textMute }}>{footer}</T>}
    </View>
  );
}

export function ProgressBar({ value, color = C.primary, height = 4 }: { value: number; color?: string; height?: number }) {
  const pct = Math.max(0, Math.min(1, value || 0)) * 100;
  return (
    <View style={[styles.progressTrack, { height }]}>
      <View style={{ width: `${pct}%`, height, backgroundColor: color, borderRadius: height }} />
    </View>
  );
}

export function Badge({ text, color = C.primary }: { text: string; color?: string }) {
  return (
    <View style={[styles.badge, { backgroundColor: color + '22' }]}>
      <Text style={[styles.badgeText, { color }]}>{text}</Text>
    </View>
  );
}

/** Folha que sobe de baixo, em vidro. */
export function Sheet({ visible, onClose, title, children }: { visible: boolean; onClose: () => void; title?: string; children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const web = Platform.OS === 'web';
  return (
    <Modal visible={visible} transparent animationType={web ? 'fade' : 'slide'} onRequestClose={onClose}>
      <Pressable style={[styles.backdrop, web && { justifyContent: 'center' }]} onPress={onClose} accessibilityLabel="Fechar">
        <Pressable style={[styles.sheetWrap, web && { paddingHorizontal: S.lg }]}>
          <Glass radius={web ? R.xl : 34} tint="rgba(14,14,20,0.55)" style={[styles.sheet, { paddingBottom: (web ? 0 : insets.bottom) + S.lg }]}>
            {!web && <View style={styles.handle} />}
            {!!title && (
              <View style={styles.sheetHeader}>
                <T variant="h2" style={{ flex: 1 }}>
                  {title}
                </T>
                <IconButton icon="close" size={18} label="Fechar" onPress={onClose} />
              </View>
            )}
            {children}
          </Glass>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

export function EmptyState({ icon, title, text, children }: { icon: IconName; title: string; text: string; children?: ReactNode }) {
  return (
    <View style={styles.empty}>
      <View style={styles.emptyIcon}>
        <Ionicons name={icon} size={34} color={C.primary} />
      </View>
      <T variant="h2" style={{ textAlign: 'center' }}>
        {title}
      </T>
      <T variant="dim" style={{ textAlign: 'center', maxWidth: 320, lineHeight: 21 }}>
        {text}
      </T>
      {children}
    </View>
  );
}

export function Loading({ text }: { text?: string }) {
  return (
    <View style={styles.loading}>
      <ActivityIndicator color={C.text} />
      {text && <T variant="dim">{text}</T>}
    </View>
  );
}

const styles = StyleSheet.create({
  text: { color: C.text },
  largeTitle: { flexDirection: 'row', alignItems: 'center', gap: S.md, paddingHorizontal: S.xl - 4, paddingBottom: S.md },
  button: {
    minHeight: 52,
    borderRadius: R.pill,
    paddingHorizontal: S.xl,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: S.sm,
  },
  buttonSmall: { minHeight: 38, paddingHorizontal: S.lg },
  buttonText: { fontSize: 16, fontWeight: '700', letterSpacing: -0.1 },
  iconButton: { borderRadius: R.pill, alignItems: 'center', justifyContent: 'center' },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    height: 36,
    paddingHorizontal: 14,
    borderRadius: R.pill,
    backgroundColor: C.surface2,
  },
  pillText: { color: C.text, fontSize: 14, fontWeight: '600' },
  dot: { width: 7, height: 7, borderRadius: 4 },
  inputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: S.sm,
    backgroundColor: C.surface2,
    borderRadius: R.md,
    paddingHorizontal: S.md,
    minHeight: 50,
  },
  input: { flex: 1, color: C.text, fontSize: 16, minHeight: 50, ...(Platform.OS === 'web' ? ({ outlineStyle: 'none' } as object) : null) },
  card: { backgroundColor: C.surface, borderRadius: R.lg, padding: S.lg, gap: S.md },
  cardInner: { padding: S.lg, gap: S.md },
  group: { backgroundColor: C.surface, borderRadius: R.lg, overflow: 'hidden' },
  listRow: { flexDirection: 'row', alignItems: 'center', paddingLeft: S.lg, minHeight: 52, gap: S.md },
  listIcon: { width: 30, height: 30, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  listBody: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: S.sm, minHeight: 52, paddingRight: S.lg },
  listDivider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: C.borderStrong },
  progressTrack: { backgroundColor: C.surface2, borderRadius: 99, overflow: 'hidden', width: '100%' },
  badge: { borderRadius: R.pill, paddingHorizontal: 8, paddingVertical: 3, alignSelf: 'flex-start' },
  badgeText: { fontSize: 12, fontWeight: '700' },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' },
  sheetWrap: { width: '100%', maxWidth: 560, alignSelf: 'center' },
  sheet: { paddingHorizontal: S.xl - 4, paddingTop: S.md, gap: S.lg },
  handle: { width: 38, height: 5, borderRadius: 3, backgroundColor: C.borderStrong, alignSelf: 'center' },
  sheetHeader: { flexDirection: 'row', alignItems: 'center', gap: S.md },
  empty: { alignItems: 'center', justifyContent: 'center', padding: S.xxl, gap: S.md, flex: 1 },
  emptyIcon: { width: 76, height: 76, borderRadius: 38, backgroundColor: C.primarySoft, alignItems: 'center', justifyContent: 'center' },
  loading: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: S.md, backgroundColor: C.bg },
});
