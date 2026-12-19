import Constants from 'expo-constants';
import { File, UploadType } from 'expo-file-system';
import { Platform } from 'react-native';

import { desktopBridge } from './platform';

/** URL da API: EXPO_PUBLIC_API_URL > app.json extra.apiUrl > dev local. */
function resolveApiUrl(): string {
  const fromEnv = process.env.EXPO_PUBLIC_API_URL;
  const fromExtra = (Constants.expoConfig?.extra as { apiUrl?: string } | undefined)?.apiUrl;
  const url = fromEnv || fromExtra;
  if (url) return url.replace(/\/$/, '');
  // Android emulator acessa o host pela 10.0.2.2
  return Platform.OS === 'android' ? 'http://10.0.2.2:8787' : 'http://localhost:8787';
}

export const API_URL = resolveApiUrl();

export type SongStatus = 'uploaded' | 'downloading' | 'processing' | 'succeeded' | 'failed';

export interface User {
  id: string;
  name: string;
  createdAt: number;
  /** e-mail da conta; vazio quando o aparelho ainda não entrou numa conta */
  email: string;
}

export interface Render {
  kind: 'pitch' | 'mix';
  param: string;
  status: 'processing' | 'succeeded' | 'failed';
  error: string;
  semitones?: number;
  stems?: Stem[];
  url?: string;
  updatedAt: number;
}

export interface Stem {
  name: string;
  url: string;
}

export interface Song {
  id: string;
  title: string;
  artist: string;
  status: SongStatus;
  progress: number;
  error: string;
  /** o que está acontecendo agora (fila do separador, nova tentativa do download...) */
  detail?: string;
  originalName: string;
  sizeBytes: number;
  bpm: number;
  key: string;
  originalUrl: string;
  source: 'upload' | 'youtube';
  sourceId: string;
  thumbnail: string;
  durationSec: number;
  stems: Stem[];
  createdAt: number;
  updatedAt: number;
  /** playlists em que a música está (só na lista da biblioteca) */
  playlists?: { id: string; title: string; pos: number; createdAt: number }[];
}

export interface YouTubeEntry {
  id: string;
  title: string;
  artist: string;
  durationSec: number;
  thumbnail: string;
  url: string;
}

export interface YouTubeResolve {
  kind: 'video' | 'playlist';
  id: string;
  title: string;
  author: string;
  entries: YouTubeEntry[];
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string
  ) {
    super(message);
  }
}

let authToken: string | null = null;
let onUnauthorized: (() => void) | null = null;

export function setAuthToken(token: string | null) {
  authToken = token;
}
export function setUnauthorizedHandler(fn: (() => void) | null) {
  onUnauthorized = fn;
}

function capitalize(msg: string) {
  return msg ? msg.charAt(0).toUpperCase() + msg.slice(1) : msg;
}

async function parseError(status: number, text: string): Promise<ApiError> {
  try {
    const data = JSON.parse(text) as { error?: { code?: string; message?: string } };
    if (data.error?.message) {
      return new ApiError(status, data.error.code ?? 'error', capitalize(data.error.message));
    }
  } catch {
    // corpo não-JSON
  }
  return new ApiError(status, 'http_error', `Erro ${status} ao falar com o servidor.`);
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(API_URL + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'network', 'Sem conexão com o servidor. Verifique sua internet.');
  }
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401 && authToken && path !== '/v1/session' && !path.startsWith('/v1/auth/')) onUnauthorized?.();
    throw await parseError(res.status, text);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

export const api = {
  session: (deviceId: string) => request<{ token: string; user: User }>('POST', '/v1/session', { deviceId }),
  me: () => request<{ user: User }>('GET', '/v1/me'),
  login: (data: { email: string; password: string; mode: 'signin' | 'signup'; deviceId: string; name?: string }) =>
    request<{ token: string; user: User }>('POST', '/v1/auth/login', data),
  resetPassword: (email: string) => request<{ ok: boolean }>('POST', '/v1/auth/reset', { email }),
  updateMe: (data: { name?: string }) => request<{ user: User }>('PATCH', '/v1/me', data),
  deleteMe: () => request<{ ok: boolean }>('DELETE', '/v1/me'),

  songs: () => request<{ songs: Song[] }>('GET', '/v1/songs').then((r) => r.songs),
  song: (id: string) => request<{ song: Song }>('GET', `/v1/songs/${id}`).then((r) => r.song),
  updateSong: (id: string, data: Partial<Pick<Song, 'title' | 'artist' | 'bpm' | 'key'>>) =>
    request<{ song: Song }>('PATCH', `/v1/songs/${id}`, data).then((r) => r.song),
  deleteSong: (id: string) => request<{ ok: boolean }>('DELETE', `/v1/songs/${id}`),
  retrySong: (id: string) => request<{ song: Song }>('POST', `/v1/songs/${id}/retry`).then((r) => r.song),
  /** Tenta de novo todas as músicas com falha; devolve quantas voltaram para a fila. */
  retryFailed: () => request<{ retried: number }>('POST', '/v1/songs/retry-failed').then((r) => r.retried),

  requestPitch: (id: string, semitones: number) =>
    request<{ render: Render }>('POST', `/v1/songs/${id}/pitch`, { semitones }).then((r) => r.render),
  pitch: (id: string, semitones: number) =>
    request<{ render: Render }>('GET', `/v1/songs/${id}/pitch/${semitones}`).then((r) => r.render),
  requestMix: (id: string, data: { semitones: number; tempo: number; volumes: Record<string, number> }) =>
    request<{ render: Render }>('POST', `/v1/songs/${id}/mix`, data).then((r) => r.render),
  mix: (id: string, param: string) =>
    request<{ render: Render }>('GET', `/v1/songs/${id}/mix/${param}`).then((r) => r.render),

  async youtubeResolve(url: string): Promise<YouTubeResolve> {
    // no Mac lê o link pela própria conexão; se não der, pergunta ao servidor
    const local = await desktopBridge?.youtubeResolve?.(url).catch(() => null);
    if (local?.ok) return local.result as YouTubeResolve;
    return request<YouTubeResolve>('POST', '/v1/youtube/resolve', { url });
  },
  /** Entrega ao servidor o áudio de um vídeo baixado neste aparelho. */
  async deliverAudio(id: string, ext: string, data: Uint8Array<ArrayBuffer>): Promise<void> {
    const res = await fetch(`${API_URL}/v1/songs/${id}/audio`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken ?? ''}`, 'Content-Type': 'application/octet-stream', 'X-Filename': `audio.${ext}` },
      body: data,
    });
    // 409: o áudio já chegou por outro caminho
    if (!res.ok && res.status !== 409) throw await parseError(res.status, await res.text());
  },
  /** Pega a música para separar neste Mac. Sem `lease`: já ficou pronta reaproveitando outra igual. */
  claimSeparation: (id: string) => request<{ lease: string; song: Song }>('POST', `/v1/songs/${id}/separation`),
  renewSeparation: (id: string, lease: string, progress: number) =>
    request<{ ok: boolean }>('POST', `/v1/songs/${id}/separation/${lease}/renew`, { progress }),
  async uploadStem(id: string, lease: string, stem: string, data: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<void> {
    const res = await fetch(`${API_URL}/v1/songs/${id}/separation/${lease}/stems/${stem}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken ?? ''}`, 'Content-Type': 'audio/mpeg' },
      body: data,
      signal,
    });
    if (!res.ok) throw await parseError(res.status, await res.text());
  },
  finishSeparation: (id: string, lease: string, data: { bpm: number; key: string; durationSec: number }) =>
    request<{ song: Song }>('POST', `/v1/songs/${id}/separation/${lease}/finish`, data),
  releaseSeparation: (id: string, lease: string, unsupported: boolean) =>
    request<{ ok: boolean }>('POST', `/v1/songs/${id}/separation/${lease}/release`, { unsupported }),
  audioFailed: (id: string, message: string) => request<{ ok: boolean }>('POST', `/v1/songs/${id}/audio-failed`, { message }),
  youtubeImport: (items: YouTubeEntry[], playlist?: { id: string; title: string }) =>
    request<{ songs: Song[]; skipped: number }>('POST', '/v1/youtube/import', {
      playlist,
      items: items.map(({ id, title, artist, durationSec }) => ({ id, title, artist, durationSec })),
    }),

  /**
   * Envia o arquivo de áudio bruto no corpo, com progresso.
   * Na web (app de Mac/Electron) recebe o Blob/File escolhido pelo usuário.
   */
  async uploadSong(
    fileUri: string,
    meta: { filename: string; title: string; artist: string; mimeType?: string; webFile?: Blob },
    onProgress?: (fraction: number) => void
  ): Promise<Song> {
    const headers = {
      Authorization: `Bearer ${authToken ?? ''}`,
      'Content-Type': meta.mimeType || 'application/octet-stream',
      'X-Filename': encodeURIComponent(meta.filename),
      'X-Title': encodeURIComponent(meta.title),
      'X-Artist': encodeURIComponent(meta.artist),
    };
    if (Platform.OS === 'web') {
      const blob = meta.webFile ?? (await (await fetch(fileUri)).blob());
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', API_URL + '/v1/songs');
        Object.entries(headers).forEach(([k, v]) => xhr.setRequestHeader(k, v));
        xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
        xhr.onload = () => resolve({ status: xhr.status, body: xhr.responseText });
        xhr.onerror = () => reject(new ApiError(0, 'network', 'Falha no envio. Verifique sua conexão.'));
        xhr.send(blob);
      });
      if (res.status < 200 || res.status >= 300) throw await parseError(res.status, res.body);
      return (JSON.parse(res.body) as { song: Song }).song;
    }
    const file = new File(fileUri);
    let result;
    try {
      result = await file.upload(API_URL + '/v1/songs', {
        httpMethod: 'POST',
        uploadType: UploadType.BINARY_CONTENT,
        mimeType: meta.mimeType || 'application/octet-stream',
        headers,
        onProgress: (p) => {
          if (p.totalBytes > 0) onProgress?.(p.bytesSent / p.totalBytes);
        },
      });
    } catch {
      throw new ApiError(0, 'network', 'Falha no envio. Verifique sua conexão e tente novamente.');
    }
    if (result.status < 200 || result.status >= 300) {
      throw await parseError(result.status, result.body);
    }
    return (JSON.parse(result.body) as { song: Song }).song;
  },
};

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return 'Algo deu errado.';
}
