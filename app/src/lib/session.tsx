import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Platform } from 'react-native';

import { api, errorMessage, setAuthToken, setUnauthorizedHandler, type User } from './api';
import { clearAllCache } from './cache';

/**
 * Cada aparelho gera um ID secreto aleatório e troca por um token de sessão na API, então o
 * app funciona sem login. Entrando com e-mail e senha (Firebase), a biblioteca do aparelho
 * passa para a conta e fica disponível em qualquer aparelho que entrar nela.
 */
const DEVICE_KEY = 'esdras.deviceId';

const secure = {
  async get(key: string) {
    if (Platform.OS === 'web') return AsyncStorage.getItem(key);
    return SecureStore.getItemAsync(key);
  },
  async set(key: string, v: string) {
    if (Platform.OS === 'web') return AsyncStorage.setItem(key, v);
    return SecureStore.setItemAsync(key, v);
  },
  async remove(key: string) {
    if (Platform.OS === 'web') return AsyncStorage.removeItem(key);
    return SecureStore.deleteItemAsync(key);
  },
};

async function getOrCreateDeviceId(): Promise<string> {
  const existing = await secure.get(DEVICE_KEY);
  if (existing && existing.length >= 32) return existing;
  const bytes = Crypto.getRandomBytes(24);
  const id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  await secure.set(DEVICE_KEY, id);
  return id;
}

interface SessionState {
  status: 'loading' | 'ready' | 'error';
  error: string;
  user: User | null;
  retry(): void;
  setUser(u: User): void;
  /** Apaga todos os dados no servidor e começa um aparelho "novo". */
  resetDevice(): Promise<void>;
  /** Entra (ou cria) uma conta com e-mail e senha; a biblioteca deste aparelho vai junto. */
  login(email: string, password: string, mode: 'signin' | 'signup', name?: string): Promise<User>;
  /** Sai da conta: este aparelho volta a ser anônimo, com a biblioteca vazia. */
  logout(): Promise<void>;
}

const SessionContext = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SessionState['status']>('loading');
  const [error, setError] = useState('');
  const [user, setUser] = useState<User | null>(null);
  const starting = useRef(false);

  /** Conecta (ou reconecta) a sessão do aparelho; o estado só muda depois da resposta. */
  const connect = useCallback(async () => {
    if (starting.current) return;
    starting.current = true;
    try {
      const deviceId = await getOrCreateDeviceId();
      const r = await api.session(deviceId);
      setAuthToken(r.token);
      setUser(r.user);
      setStatus('ready');
    } catch (e) {
      setError(errorMessage(e));
      setStatus('error');
    } finally {
      starting.current = false;
    }
  }, []);

  const start = useCallback(async () => {
    setStatus('loading');
    await connect();
  }, [connect]);

  useEffect(() => {
    getOrCreateDeviceId()
      .then(() => connect())
      .catch(() => {});
    // token expirado: renova a sessão com o mesmo aparelho
    setUnauthorizedHandler(() => void connect());
    return () => setUnauthorizedHandler(null);
  }, [connect]);

  const value = useMemo<SessionState>(
    () => ({
      status,
      error,
      user,
      setUser,
      retry: () => void start(),
      async login(email, password, mode, name) {
        const deviceId = await getOrCreateDeviceId();
        const r = await api.login({ email, password, mode, deviceId, name });
        setAuthToken(r.token);
        setUser(r.user);
        return r.user;
      },
      async logout() {
        await secure.remove(DEVICE_KEY);
        clearAllCache();
        setAuthToken(null);
        setUser(null);
        await start();
      },
      async resetDevice() {
        await api.deleteMe();
        await secure.remove(DEVICE_KEY);
        clearAllCache();
        setAuthToken(null);
        await start();
      },
    }),
    [status, error, user, start]
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession() {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession fora do SessionProvider');
  return ctx;
}
