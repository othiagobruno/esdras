import * as Sharing from 'expo-sharing';
import { Platform } from 'react-native';

import { downloadToCache } from './cache';
import { notify } from './dialog';

function safeName(name: string) {
  return name.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'audio';
}

/**
 * Entrega um arquivo de áudio ao usuário:
 * - celular: abre a folha de compartilhamento (salvar em Arquivos, WhatsApp, AirDrop...)
 * - Mac/web: baixa o arquivo (no Electron abre o diálogo "Salvar como").
 */
export async function shareAudio(opts: { localUri?: string | null; url: string; filename: string }) {
  const filename = safeName(opts.filename.replace(/\.mp3$/i, '')) + '.mp3';
  if (Platform.OS === 'web') {
    const a = document.createElement('a');
    a.href = opts.url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return;
  }
  const uri = opts.localUri ?? (await downloadToCache(opts.url, filename));
  if (!(await Sharing.isAvailableAsync())) {
    notify('Compartilhamento indisponível neste aparelho.');
    return;
  }
  await Sharing.shareAsync(uri, { mimeType: 'audio/mpeg', dialogTitle: filename, UTI: 'public.mp3' });
}
