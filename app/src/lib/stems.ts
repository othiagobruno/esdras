import type { ComponentProps } from 'react';
import type Ionicons from '@expo/vector-icons/Ionicons';

export type StemName = 'vocals' | 'guitar' | 'drums' | 'bass' | 'piano' | 'other';

type IconName = ComponentProps<typeof Ionicons>['name'];

export const STEM_META: Record<StemName, { label: string; short: string; color: string; icon: IconName }> = {
  vocals: { label: 'Voz', short: 'VOZ', color: '#F472B6', icon: 'mic' },
  guitar: { label: 'Violão / Guitarra', short: 'VIO', color: '#FBBF24', icon: 'musical-note' },
  drums: { label: 'Bateria', short: 'BAT', color: '#F87171', icon: 'disc' },
  bass: { label: 'Baixo', short: 'BAI', color: '#60A5FA', icon: 'pulse' },
  piano: { label: 'Teclado', short: 'TEC', color: '#34D399', icon: 'keypad' },
  other: { label: 'Outros', short: 'OUT', color: '#A78BFA', icon: 'layers' },
};

export const STEM_ORDER: StemName[] = ['vocals', 'guitar', 'drums', 'bass', 'piano', 'other'];

export function stemMeta(name: string) {
  return STEM_META[name as StemName] ?? { label: name, short: name.slice(0, 3).toUpperCase(), color: '#A3A3B8', icon: 'musical-notes' as IconName };
}
