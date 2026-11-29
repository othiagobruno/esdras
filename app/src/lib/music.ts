/** Utilitários musicais: tonalidades e formatação. */

const SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const PT: Record<string, string> = {
  C: 'Dó', 'C#': 'Dó#', Db: 'Réb', D: 'Ré', 'D#': 'Ré#', Eb: 'Mib', E: 'Mi', F: 'Fá', 'F#': 'Fá#', Gb: 'Solb',
  G: 'Sol', 'G#': 'Sol#', Ab: 'Láb', A: 'Lá', 'A#': 'Lá#', Bb: 'Sib', B: 'Si',
};

/** Tonalidades oferecidas no seletor (maiores e menores). */
export const KEYS = [
  ...['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'],
  ...['Cm', 'C#m', 'Dm', 'Ebm', 'Em', 'Fm', 'F#m', 'Gm', 'G#m', 'Am', 'Bbm', 'Bm'],
];

function parseKey(key: string): { index: number; minor: boolean; flat: boolean } | null {
  const m = /^([A-G])([#b]?)(m?)$/.exec(key.trim());
  if (!m) return null;
  const name = m[1] + m[2];
  let index = SHARP.indexOf(name);
  if (index < 0) index = FLAT.indexOf(name);
  if (index < 0) return null;
  return { index, minor: m[3] === 'm', flat: m[2] === 'b' || ['F', 'Bb', 'Eb', 'Ab', 'Db', 'Dm', 'Gm', 'Cm', 'Fm'].includes(key) };
}

/** Transpõe uma tonalidade ("G", "F#m"...) em N semitons. */
export function transposeKey(key: string, semitones: number): string {
  const p = parseKey(key);
  if (!p) return key;
  const idx = (((p.index + semitones) % 12) + 12) % 12;
  const names = p.flat ? FLAT : SHARP;
  return names[idx] + (p.minor ? 'm' : '');
}

/** Nome em português: "G" -> "Sol", "F#m" -> "Fá# menor". */
export function keyNamePt(key: string): string {
  const m = /^([A-G][#b]?)(m?)$/.exec(key.trim());
  if (!m) return key;
  return (PT[m[1]] ?? m[1]) + (m[2] ? ' menor' : ' maior');
}

export function formatSemitones(n: number): string {
  if (n === 0) return 'Original';
  return `${n > 0 ? '+' : '−'}${Math.abs(n)} ${Math.abs(n) === 1 ? 'semitom' : 'semitons'}`;
}

export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
