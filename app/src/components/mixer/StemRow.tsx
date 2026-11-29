import Ionicons from '@expo/vector-icons/Ionicons';
import Slider from '@react-native-community/slider';
import { memo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { C, S, tabular } from '@/constants/theme';
import type { TrackMix } from '@/lib/audio/engine';
import { stemMeta } from '@/lib/stems';

import { T } from '../ui';

export const StemRow = memo(function StemRow({
  name,
  mix,
  anySolo,
  last,
  onChange,
}: {
  name: string;
  mix: TrackMix;
  anySolo: boolean;
  last?: boolean;
  onChange: (name: string, patch: Partial<TrackMix>) => void;
}) {
  const meta = stemMeta(name);
  const audible = anySolo ? mix.solo && !mix.muted : !mix.muted;
  return (
    <View style={[styles.row, !last && styles.divider]}>
      <View style={[styles.icon, { backgroundColor: audible ? 'rgba(255,255,255,0.15)' : 'rgba(255,255,255,0.06)' }]}>
        <Ionicons name={meta.icon} size={18} color={audible ? '#FFFFFF' : C.textMute} />
      </View>
      <View style={{ flex: 1, opacity: audible ? 1 : 0.45 }}>
        <View style={styles.titleRow}>
          <T style={{ fontWeight: '600', flex: 1, fontSize: 15 }} numberOfLines={1}>
            {meta.label}
          </T>
          <T variant="small" style={[{ fontSize: 12, color: C.textMute }, tabular]}>
            {Math.round(mix.volume * 100)}
          </T>
        </View>
        <Slider
          style={styles.slider}
          minimumValue={0}
          maximumValue={1}
          step={0.01}
          value={mix.volume}
          onValueChange={(v) => onChange(name, { volume: v })}
          minimumTrackTintColor="#FFFFFF"
          maximumTrackTintColor="rgba(255,255,255,0.12)"
          thumbTintColor="#FFFFFF"
          accessibilityLabel={`Volume ${meta.label}`}
        />
      </View>
      <Toggle label="M" active={mix.muted} color="#FFFFFF" onPress={() => onChange(name, { muted: !mix.muted })} a11y={`Silenciar ${meta.label}`} />
      <Toggle label="S" active={mix.solo} color="#FFFFFF" onPress={() => onChange(name, { solo: !mix.solo })} a11y={`Solo ${meta.label}`} />
    </View>
  );
});

function Toggle({ label, active, color, onPress, a11y }: { label: string; active: boolean; color: string; onPress: () => void; a11y: string }) {
  return (
    <Pressable
      onPress={onPress}
      hitSlop={4}
      accessibilityRole="switch"
      accessibilityState={{ checked: active }}
      accessibilityLabel={a11y}
      style={({ pressed }) => [styles.toggle, active && { backgroundColor: color }, pressed && { opacity: 0.7 }]}>
      <Text style={[styles.toggleText, active && { color: '#0B0B10' }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: S.md, paddingVertical: 10, paddingHorizontal: S.md },
  divider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: C.border },
  icon: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  titleRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 2 },
  slider: { height: 30, marginHorizontal: -4 },
  toggle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.08)',
  },
  toggleText: { color: C.textDim, fontWeight: '800', fontSize: 13 },
});
