import { createClient } from '@supabase/supabase-js';
import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import 'react-native-url-polyfill/auto';

// Vercel preview builds (pull-request links) talk to the separate test
// database, so trying things out never touches real houses or notifies real
// users. EXPO_PUBLIC_APP_ENV is stamped at build time by vercel.json; the live
// site and native builds never set it to 'preview' and keep the main project.
const isPreviewBuild = process.env.EXPO_PUBLIC_APP_ENV === 'preview';
const stagingUrl = process.env.EXPO_PUBLIC_STAGING_SUPABASE_URL;
const stagingAnonKey = process.env.EXPO_PUBLIC_STAGING_SUPABASE_ANON_KEY;
// The URL and key must come from the same project, so the test database is
// used only when both are set; otherwise the pair falls back together.
const useStaging = isPreviewBuild && !!stagingUrl && !!stagingAnonKey;
const supabaseUrl = useStaging ? stagingUrl : process.env.EXPO_PUBLIC_SUPABASE_URL;
const supabaseAnonKey = useStaging ? stagingAnonKey : process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error('Missing Supabase environment variables. Check your .env file.');
}

/** The project this build talks to (the test one on preview links), for building function addresses. */
export const SUPABASE_URL: string = supabaseUrl;

// SecureStore has a 2048-byte limit per key.
// Supabase sessions (JWT + user object) exceed this, so we chunk large values.
const CHUNK_SIZE = 1800;

async function setChunked(key: string, value: string): Promise<void> {
  const chunks = Math.ceil(value.length / CHUNK_SIZE);
  await SecureStore.setItemAsync(`${key}__n`, String(chunks));
  for (let i = 0; i < chunks; i++) {
    await SecureStore.setItemAsync(
      `${key}__${i}`,
      value.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE)
    );
  }
}

async function getChunked(key: string): Promise<string | null> {
  const countStr = await SecureStore.getItemAsync(`${key}__n`);
  if (!countStr) {
    // Fall back to reading un-chunked value (handles existing sessions)
    return SecureStore.getItemAsync(key);
  }
  const count = parseInt(countStr, 10);
  const parts: string[] = [];
  for (let i = 0; i < count; i++) {
    const part = await SecureStore.getItemAsync(`${key}__${i}`);
    if (part === null) return null;
    parts.push(part);
  }
  return parts.join('');
}

async function removeChunked(key: string): Promise<void> {
  const countStr = await SecureStore.getItemAsync(`${key}__n`);
  if (countStr) {
    const count = parseInt(countStr, 10);
    await SecureStore.deleteItemAsync(`${key}__n`);
    for (let i = 0; i < count; i++) {
      await SecureStore.deleteItemAsync(`${key}__${i}`);
    }
  }
  // Also clean up any legacy un-chunked value
  await SecureStore.deleteItemAsync(key).catch(() => {});
}

// iOS/Android: store tokens in the device's encrypted secure vault (iOS Keychain / Android Keystore).
// Web: fall back to localStorage (no Keychain available in browser).
const authStorage =
  Platform.OS === 'web'
    ? {
        getItem: (key: string): string | null => {
          if (typeof window === 'undefined') return null;
          return window.localStorage.getItem(key);
        },
        setItem: (key: string, value: string): void => {
          if (typeof window !== 'undefined') window.localStorage.setItem(key, value);
        },
        removeItem: (key: string): void => {
          if (typeof window !== 'undefined') window.localStorage.removeItem(key);
        },
      }
    : {
        getItem: (key: string): Promise<string | null> => getChunked(key),
        setItem: (key: string, value: string): Promise<void> => setChunked(key, value),
        removeItem: (key: string): Promise<void> => removeChunked(key),
      };

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    storage: authStorage,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
  },
});
