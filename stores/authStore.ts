import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import { AppState, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { supabase } from '@lib/supabase';
import { identifyUser, clearUser, captureError } from '@lib/errorTracking';
import { registerPushToken, unregisterPushToken } from '@lib/notifications';
import { registerWebPush, unregisterWebPush } from '@lib/webPush';
import { emailOtpSchema, signUpSchema, uuidSchema } from '@utils/validation';
import type { User, Session, AuthChangeEvent } from '@supabase/supabase-js';

const PENDING_EMAIL_KEY = 'housemates_pending_email_v1';
const CURRENT_TERMS_VERSION = '2026-05-10';

// Serializes all pending-email mutations so concurrent fire-and-forget writes
// can never restore stale data — the latest call always wins.
let _pendingEmailSeq: Promise<void> = Promise.resolve();

async function savePendingEmail(email: string): Promise<void> {
  const write = _pendingEmailSeq.then(() =>
    AsyncStorage.setItem(PENDING_EMAIL_KEY, email).catch(() => {})
  );
  _pendingEmailSeq = write;
  return write;
}

async function loadPendingEmail(): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(PENDING_EMAIL_KEY);
  } catch {
    return null;
  }
}

async function clearPendingEmail(): Promise<void> {
  const del = _pendingEmailSeq.then(() =>
    AsyncStorage.removeItem(PENDING_EMAIL_KEY).catch(() => {})
  );
  _pendingEmailSeq = del;
  return del;
}

// ── Persistent house cache ───────────────────────────────────────────────────────
// Stores houseId keyed by userId so the app never forgets which house
// a user belongs to, even across refreshes or platform switches.
// Mobile: expo-secure-store (iOS Keychain / Android Keystore — survives reinstalls
//         and is never cleared by the OS under memory pressure).
// Web:    localStorage (best available, cleared only on explicit user action).
const HOUSE_CACHE_PREFIX = 'housemates_house_v1_';

interface SecureStoreModule {
  setItemAsync(key: string, value: string): Promise<void>;
  getItemAsync(key: string): Promise<string | null>;
  deleteItemAsync(key: string): Promise<void>;
}

function getSecureStore(): SecureStoreModule {
  // expo-secure-store is native-only — never import it at the top level
  // or the web build will crash. Lazy require is safe because this code
  // path is only reached when Platform.OS !== 'web'.
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
  return require('expo-secure-store') as SecureStoreModule;
}

async function cacheHouseId(userId: string, houseId: string): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(HOUSE_CACHE_PREFIX + userId, houseId);
      }
    } else {
      await getSecureStore().setItemAsync(HOUSE_CACHE_PREFIX + userId, houseId);
    }
  } catch {
    /* non-fatal */
  }
}

async function getCachedHouseId(userId: string): Promise<string | null> {
  try {
    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined') {
        return window.localStorage.getItem(HOUSE_CACHE_PREFIX + userId);
      }
      return null;
    }
    return await getSecureStore().getItemAsync(HOUSE_CACHE_PREFIX + userId);
  } catch {
    return null;
  }
}

async function clearCachedHouseId(userId: string): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined') {
        window.localStorage.removeItem(HOUSE_CACHE_PREFIX + userId);
      }
    } else {
      await getSecureStore().deleteItemAsync(HOUSE_CACHE_PREFIX + userId);
    }
  } catch {
    /* non-fatal */
  }
}

// Map raw Supabase error messages to user-friendly text so internal
// server details are never shown on screen.
function sanitizeAuthError(err: unknown): string {
  const msg = err instanceof Error ? err.message.toLowerCase() : '';
  if (msg.includes('invalid login credentials') || msg.includes('invalid email or password')) {
    return 'Incorrect email or password';
  }
  if (msg.includes('email not confirmed')) return 'Please verify your email before signing in';
  if (msg.includes('user already registered') || msg.includes('already been registered')) {
    return 'An account with this email already exists';
  }
  if (msg.includes('rate limit') || msg.includes('too many requests')) {
    return 'Too many attempts. Please wait a moment and try again';
  }
  if (
    msg.includes('otp') ||
    (msg.includes('token') && (msg.includes('expired') || msg.includes('invalid')))
  ) {
    return 'Invalid or expired code. Request a new one';
  }
  // Covers RN ("Network request failed"), Chrome ("Failed to fetch"),
  // Safari ("Load failed") and Node ("fetch failed")
  if (msg.includes('network') || msg.includes('fetch') || msg.includes('load failed')) {
    return 'Connection error. Check your internet and try again';
  }
  if (msg.includes('weak password') || msg.includes('password')) {
    return 'Password does not meet requirements';
  }
  return 'Something went wrong. Please try again';
}

export interface MemberPermissions {
  bills: boolean;
  grocery: boolean;
  parking: boolean;
  chores: boolean;
  chat: boolean;
  photos: boolean;
  voting: boolean;
  maintenance: boolean;
  condition: boolean;
}

export type MemberRole = 'owner' | 'admin' | 'member';

export const DEFAULT_PERMISSIONS: MemberPermissions = {
  bills: true,
  grocery: true,
  parking: true,
  chores: true,
  chat: true,
  photos: true,
  voting: true,
  maintenance: true,
  condition: true,
};

export interface Profile {
  id: string;
  name: string;
  avatarColor: string;
  avatarUrl?: string;
  coverUrl?: string;
}

interface AuthStore {
  user: User | null;
  session: Session | null;
  profile: Profile | null;
  houseId: string | null;
  role: MemberRole | null;
  permissions: MemberPermissions;
  isLoading: boolean;
  error: string | null;
  pendingEmail: string | null;
  // In-memory only (never persisted) — lets a typo'd signup email be corrected
  // on the verify screen, or the signup form restored, without losing what the
  // user already typed. Cleared once verification succeeds, on sign-in/out, or
  // never survives an app restart (that's fine — the fallback is re-entering).
  pendingSignupPassword: string | null;
  pendingSignupName: string | null;
  pendingSignupAvatarColor: string | null;

  isPasswordRecovery: boolean;
  needsTermsAcceptance: boolean;
  initialize: () => Promise<void>;
  signUp: (
    email: string,
    password: string,
    name: string,
    avatarColor: string
  ) => Promise<{ needsVerification: boolean }>;
  resendVerification: (email: string) => Promise<void>;
  correctPendingEmail: (newEmail: string) => Promise<{ needsVerification: boolean }>;
  verifyEmailOtp: (email: string, token: string) => Promise<void>;
  signIn: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  updateProfile: (name: string) => Promise<void>;
  updateEmail: (email: string) => Promise<void>;
  uploadAvatar: (uri: string, mimeType?: string, base64?: string) => Promise<void>;
  removeAvatar: () => Promise<void>;
  uploadCover: (uri: string, mimeType?: string, base64?: string) => Promise<void>;
  removeCover: () => Promise<void>;
  setHouseId: (houseId: string) => void;
  reloadMembership: () => Promise<void>;
  leaveHouse: (newOwnerUserId?: string) => Promise<void>;
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  deleteAccount: () => Promise<void>;
  acceptUpdatedTerms: () => Promise<void>;
  clearError: () => void;
  clearPasswordRecovery: () => void;
}

let _appStateSub: ReturnType<typeof AppState.addEventListener> | null = null;

// Monotonic id for auth events. Lives at module scope so both the deferred
// handleAuthChange work (inside initialize) and signOut() can access it.
// Incrementing before signOut() clears local state ensures any in-flight
// deferred handler from an earlier event sees a stale id and bails out,
// preventing it from writing user/session back into the cleared store.
let latestAuthEventId = 0;

export const useAuthStore = create<AuthStore>()(
  devtools(
    (set) => ({
      user: null,
      session: null,
      profile: null,
      houseId: null,
      role: null,
      permissions: DEFAULT_PERMISSIONS,
      isLoading: true,
      error: null,
      pendingEmail: null,
      pendingSignupPassword: null,
      pendingSignupName: null,
      pendingSignupAvatarColor: null,
      isPasswordRecovery: false,
      needsTermsAcceptance: false,

      initialize: async (): Promise<void> => {
        // Remove any previously attached AppState listener before re-attaching
        // (guards against double-init on Fast Refresh or double render)
        _appStateSub?.remove();
        _appStateSub = AppState.addEventListener('change', (state) => {
          if (state === 'active') {
            supabase.auth.startAutoRefresh().catch(() => {
              // Stale token — sign out silently so the user lands on the login screen
              supabase.auth.signOut().catch(() => {});
            });
          } else {
            supabase.auth.stopAutoRefresh();
          }
        });

        // Flag so the listener ignores the SIGNED_IN that fires on startup —
        // the initial session is handled below by getSession() instead.
        let initialSessionHandled = false;

        const handleAuthChange = async (
          eventId: number,
          session: Session | null
        ): Promise<void> => {
          try {
            if (session?.user) {
              const [profile, memberData, consentOk] = await Promise.all([
                fetchProfile(
                  session.user.id,
                  session.user.user_metadata as Record<string, unknown>,
                  { deferPhotos: true }
                ),
                fetchMemberData(session.user.id),
                hasCurrentConsent(session.user.id),
              ]);
              if (eventId !== latestAuthEventId) return; // superseded by a newer event
              identifyUser(session.user.id);
              set({
                user: session.user,
                session,
                profile,
                houseId: memberData.houseId,
                role: memberData.role,
                permissions: memberData.permissions,
                needsTermsAcceptance: !consentOk,
                error: null,
              });
              void hydrateProfilePhotos(session.user.id);
              if (memberData.houseId) {
                registerPushToken(session.user.id, memberData.houseId);
                registerWebPush(session.user.id, memberData.houseId);
              }
            } else {
              if (eventId !== latestAuthEventId) return; // superseded by a newer event
              const prev = useAuthStore.getState();
              if (prev.user && prev.houseId) {
                unregisterPushToken(prev.user.id, prev.houseId);
                unregisterWebPush(prev.user.id, prev.houseId);
              }
              recentlyConsentedUserId = null; // don't carry a consent pass across accounts
              clearUser();
              set({
                user: null,
                session: null,
                profile: null,
                houseId: null,
                role: null,
                permissions: DEFAULT_PERMISSIONS,
              });
            }
          } catch (err) {
            if (eventId !== latestAuthEventId) return;
            const userId = session?.user?.id ?? '';
            const { houseId } = useAuthStore.getState();
            captureError(err, { context: 'auth-state-change', userId, houseId: houseId ?? '' });
            set({ error: 'Something went wrong. Please sign in again.' });
          }
        };

        supabase.auth.onAuthStateChange((event: AuthChangeEvent, session): void => {
          const eventId = ++latestAuthEventId;

          if (event === 'PASSWORD_RECOVERY') {
            set({ isPasswordRecovery: true });
            return;
          }

          // Let getSession() own the first load so we never double-fetch
          if (!initialSessionHandled) return;

          // Token refresh: just swap the session object, no extra DB calls.
          // latestAuthEventId is already incremented above, so any pending
          // deferred handler from an earlier event is now invalidated.
          if (event === 'TOKEN_REFRESHED' && session) {
            set({ session });
            return;
          }

          // Defer all Supabase-touching work out of this callback. Supabase
          // serializes auth calls behind an internal lock and awaits this
          // callback *inside* that lock; doing Supabase calls here (which
          // re-acquire the lock) synchronously deadlocks the very operation
          // that fired the event — e.g. updateUser() during password reset,
          // which would hang forever. setTimeout(…, 0) runs the work after the
          // lock has been released.
          setTimeout((): void => {
            void handleAuthChange(eventId, session);
          }, 0);
        });

        // Restore pending verification email across restarts
        const restoredEmail = await loadPendingEmail();
        if (restoredEmail) set({ pendingEmail: restoredEmail });

        try {
          const {
            data: { session },
            error: sessionError,
          } = await supabase.auth.getSession();
          // Invalid / expired refresh token — clear it so the user is redirected to login
          if (sessionError) {
            await supabase.auth.signOut().catch(() => {});
            set({ isLoading: false });
            return;
          }
          if (session?.user) {
            const [profile, memberData, consentOk] = await Promise.all([
              fetchProfile(session.user.id, session.user.user_metadata as Record<string, unknown>, {
                deferPhotos: true,
              }),
              fetchMemberData(session.user.id),
              hasCurrentConsent(session.user.id),
            ]);
            identifyUser(session.user.id);
            set({
              user: session.user,
              session,
              profile,
              houseId: memberData.houseId,
              role: memberData.role,
              permissions: memberData.permissions,
              needsTermsAcceptance: !consentOk,
              isLoading: false,
            });
            void hydrateProfilePhotos(session.user.id);
            if (memberData.houseId) {
              registerPushToken(session.user.id, memberData.houseId);
              registerWebPush(session.user.id, memberData.houseId);
            }
          } else {
            set({ isLoading: false });
          }
        } catch (err) {
          captureError(err, { context: 'auth-initialize' });
          set({ isLoading: false });
        } finally {
          initialSessionHandled = true;
        }
      },

      signUp: async (
        email,
        password,
        name,
        avatarColor
      ): Promise<{ needsVerification: boolean }> => {
        set({ isLoading: true, error: null });
        try {
          const { data, error } = await supabase.auth.signUp({
            email,
            password,
            options: { data: { name, avatar_color: avatarColor } },
          });
          if (error) throw error;
          if (data.user) {
            // The user completed the clickwrap on the signup screen — remember it so
            // the consent gate never re-prompts them this session (clickwrap already
            // formed the agreement).
            recentlyConsentedUserId = data.user.id;

            // If session is null, email confirmation is required. We can't write the
            // consent row yet — with no session, RLS (user_id = auth.uid()) rejects it —
            // so it's persisted right after the user verifies, in verifyEmailOtp.
            // The handle_new_user trigger already created the profile row.
            if (!data.session) {
              set({
                pendingEmail: email,
                pendingSignupPassword: password,
                pendingSignupName: name,
                pendingSignupAvatarColor: avatarColor,
                isLoading: false,
              });
              await savePendingEmail(email);
              return { needsVerification: true };
            }
            // Session exists (email confirmation off) — record consent now that
            // auth.uid() is set, before any auth event re-checks the gate.
            await persistConsent(data.user.id);
            const profile = await fetchProfile(
              data.user.id,
              data.user.user_metadata as Record<string, unknown>
            );
            set({
              user: data.user,
              session: data.session,
              profile,
              needsTermsAcceptance: false,
              isLoading: false,
              pendingSignupPassword: null,
              pendingSignupName: null,
              pendingSignupAvatarColor: null,
            });
          }
          return { needsVerification: false };
        } catch (err) {
          const message = sanitizeAuthError(err);
          set({ error: message, isLoading: false });
          throw new Error(message);
        }
      },

      resendVerification: async (email): Promise<void> => {
        const { error } = await supabase.auth.resend({ type: 'signup', email });
        if (error) throw new Error('Could not resend. Please try again.');
      },

      // Fixes a typo'd signup email without losing the name/password already
      // entered: re-runs signUp() against the corrected address using what was
      // remembered from the original submission. The old (mistyped) address is
      // left as an unconfirmed, unclaimed auth account — harmless, but not
      // cleaned up here.
      correctPendingEmail: async (newEmail): Promise<{ needsVerification: boolean }> => {
        try {
          const parsed = signUpSchema.shape.email.safeParse(newEmail);
          if (!parsed.success) throw new Error('Please enter a valid email address');
          const { pendingSignupPassword, pendingSignupName, pendingSignupAvatarColor } =
            useAuthStore.getState();
          if (!pendingSignupPassword || !pendingSignupName) {
            throw new Error('Please go back and sign up again.');
          }
          return await useAuthStore
            .getState()
            .signUp(
              parsed.data,
              pendingSignupPassword,
              pendingSignupName,
              pendingSignupAvatarColor ?? '#6366f1'
            );
        } catch (err) {
          if (err instanceof Error) throw err;
          throw new Error('Could not update email. Please try again.');
        }
      },

      verifyEmailOtp: async (email, token): Promise<void> => {
        set({ isLoading: true, error: null });
        try {
          const parsed = emailOtpSchema.parse({ email, token });
          const { data, error } = await supabase.auth.verifyOtp({
            email: parsed.email,
            token: parsed.token,
            type: 'signup',
          });
          if (error) throw error;
          if (data.user && data.session) {
            // This is a brand-new user verifying their email — they already agreed to
            // the terms on the signup screen. Mark it so the gate passes, then persist
            // the consent row now that a session (and auth.uid()) finally exists.
            recentlyConsentedUserId = data.user.id;
            await persistConsent(data.user.id);
            const [profile, memberData, consentOk] = await Promise.all([
              fetchProfile(data.user.id, data.user.user_metadata as Record<string, unknown>),
              fetchMemberData(data.user.id),
              hasCurrentConsent(data.user.id),
            ]);
            clearPendingEmail().catch(() => {});
            set({
              user: data.user,
              session: data.session,
              profile,
              houseId: memberData.houseId,
              role: memberData.role,
              permissions: memberData.permissions,
              needsTermsAcceptance: !consentOk,
              isLoading: false,
              pendingEmail: null,
              pendingSignupPassword: null,
              pendingSignupName: null,
              pendingSignupAvatarColor: null,
            });
            if (memberData.houseId) {
              registerPushToken(data.user.id, memberData.houseId);
              registerWebPush(data.user.id, memberData.houseId);
            }
          } else {
            // Supabase can resolve verifyOtp with no user/session and no error
            // (e.g. an already-used or invalid token). Treat that as a failed
            // verification so the screen surfaces the invalid-code message
            // instead of waiting for a sign-in that never arrives.
            throw new Error('Invalid or expired token');
          }
        } catch (err) {
          const message = sanitizeAuthError(err);
          set({ error: message, isLoading: false });
          throw new Error(message);
        }
      },

      signIn: async (email, password): Promise<void> => {
        set({ isLoading: true, error: null });
        try {
          const { data, error } = await supabase.auth.signInWithPassword({ email, password });
          if (error) throw error;
          if (data.user) {
            const [profile, memberData, consentOk] = await Promise.all([
              fetchProfile(data.user.id, data.user.user_metadata as Record<string, unknown>, {
                deferPhotos: true,
              }),
              fetchMemberData(data.user.id),
              hasCurrentConsent(data.user.id),
            ]);
            clearPendingEmail().catch(() => {});
            set({
              user: data.user,
              session: data.session,
              profile,
              houseId: memberData.houseId,
              role: memberData.role,
              permissions: memberData.permissions,
              needsTermsAcceptance: !consentOk,
              isLoading: false,
              pendingEmail: null,
              pendingSignupPassword: null,
              pendingSignupName: null,
              pendingSignupAvatarColor: null,
            });
            void hydrateProfilePhotos(data.user.id);
            if (memberData.houseId) {
              registerPushToken(data.user.id, memberData.houseId);
              registerWebPush(data.user.id, memberData.houseId);
            }
          }
        } catch (err) {
          const message = sanitizeAuthError(err);
          set({ error: message, isLoading: false });
          throw new Error(message);
        }
      },

      signOut: async (): Promise<void> => {
        // Unregister push tokens before clearing state so we still have the IDs.
        // Done here explicitly because if signOut() fails (expired token), onAuthStateChange
        // never fires and tokens would otherwise remain registered indefinitely.
        const { user: prevUser, houseId: prevHouseId } = useAuthStore.getState();
        if (prevUser && prevHouseId) {
          unregisterPushToken(prevUser.id, prevHouseId);
          unregisterWebPush(prevUser.id, prevHouseId);
        }
        // Invalidate any in-flight deferred auth handlers before clearing state.
        // If signOut() fails (e.g. expired token), onAuthStateChange never fires,
        // so a pending deferred handler from an earlier event could otherwise
        // overwrite the local sign-out with its stale user/session data.
        ++latestAuthEventId;
        recentlyConsentedUserId = null; // don't carry a consent pass across accounts
        // Clear local state regardless of whether the Supabase call succeeds
        // (e.g. expired token will cause signOut to fail but user should still be logged out locally)
        await supabase.auth.signOut().catch(() => {});
        clearPendingEmail().catch(() => {});
        set({
          user: null,
          session: null,
          profile: null,
          houseId: null,
          role: null,
          permissions: DEFAULT_PERMISSIONS,
          pendingEmail: null,
          pendingSignupPassword: null,
          pendingSignupName: null,
          pendingSignupAvatarColor: null,
          // Signing out ends any in-progress password recovery. Leaving this
          // flag set would trap the user on the reset-password screen (the
          // navigation guard force-redirects there while it is true).
          isPasswordRecovery: false,
        });
      },

      updateProfile: async (name: string): Promise<void> => {
        const { user } = useAuthStore.getState();
        if (!user) return;
        const { error } = await supabase.from('profiles').update({ name }).eq('id', user.id);
        if (error) throw new Error('Could not update name. Please try again.');
        set((s) => ({ profile: s.profile ? { ...s.profile, name } : s.profile }));
      },

      updateEmail: async (email: string): Promise<void> => {
        const { error } = await supabase.auth.updateUser({ email });
        if (error) throw new Error('Could not update email. Please try again.');
      },

      changePassword: async (currentPassword: string, newPassword: string): Promise<void> => {
        const { user } = useAuthStore.getState();
        if (!user?.email) throw new Error('Not signed in.');
        const { error: verifyError } = await supabase.auth.signInWithPassword({
          email: user.email,
          password: currentPassword,
        });
        if (verifyError) throw new Error('Current password is incorrect.');
        if (newPassword.length < 8) throw new Error('Password must be at least 8 characters.');
        if (!/[A-Z]/.test(newPassword))
          throw new Error('Password must include at least one uppercase letter.');
        if (!/[0-9]/.test(newPassword))
          throw new Error('Password must include at least one number.');
        const { error } = await supabase.auth.updateUser({ password: newPassword });
        if (error) throw new Error('Could not update password. Please try again.');
        // Sign out all other sessions (other devices) so only this device stays logged in
        await supabase.auth.signOut({ scope: 'others' });
      },

      uploadAvatar: async (
        uri: string,
        mimeType = 'image/jpeg',
        base64?: string
      ): Promise<void> => {
        const { user } = useAuthStore.getState();
        if (!user) return;
        const path = `${user.id}/avatar`;
        const { buffer, contentType } = await resolveUploadData(uri, mimeType, base64);
        if (buffer.byteLength > 5 * 1024 * 1024)
          throw new Error('Photo must be under 5 MB. Please crop or compress the image.');
        const { error: uploadError } = await supabase.storage
          .from('profiles')
          .upload(path, buffer, { contentType, upsert: true });
        if (uploadError) {
          captureError(uploadError, { context: 'upload-avatar' });
          throw new Error('Could not upload photo. Please try again.');
        }
        // Store a marker so fetchProfile knows a photo exists.
        // We do NOT store a signed/public URL because those can expire or be inaccessible
        // if the bucket public flag isn't set — instead we always generate a fresh signed URL.
        const placeholder = `profiles:${path}`;
        const { error: updateError } = await supabase
          .from('profiles')
          .update({ avatar_url: placeholder })
          .eq('id', user.id);
        if (updateError) {
          captureError(updateError, { context: 'update-avatar-url' });
          throw new Error('Could not save photo. Please try again.');
        }
        // Generate a signed URL for immediate display (bypasses public-bucket requirement)
        const { data: signed } = await supabase.storage
          .from('profiles')
          .createSignedUrl(path, 60 * 60 * 24 * 365);
        if (!signed?.signedUrl) throw new Error('Could not generate photo URL. Please try again.');
        set((s) => ({
          profile: s.profile ? { ...s.profile, avatarUrl: signed.signedUrl } : s.profile,
        }));
      },

      removeAvatar: async (): Promise<void> => {
        const { user } = useAuthStore.getState();
        if (!user) return;
        await supabase.storage.from('profiles').remove([`${user.id}/avatar`]);
        await supabase.from('profiles').update({ avatar_url: null }).eq('id', user.id);
        forgetSignedPhoto(user.id, 'avatar');
        set((s) => ({ profile: s.profile ? { ...s.profile, avatarUrl: undefined } : s.profile }));
      },

      uploadCover: async (uri: string, mimeType = 'image/jpeg', base64?: string): Promise<void> => {
        const { user } = useAuthStore.getState();
        if (!user) return;
        const path = `${user.id}/cover`;
        const { buffer, contentType } = await resolveUploadData(uri, mimeType, base64);
        if (buffer.byteLength > 10 * 1024 * 1024)
          throw new Error('Cover photo must be under 10 MB. Please use a smaller image.');
        const { error: uploadError } = await supabase.storage
          .from('profiles')
          .upload(path, buffer, { contentType, upsert: true });
        if (uploadError) {
          captureError(uploadError, { context: 'upload-cover' });
          throw new Error('Could not upload cover photo. Please try again.');
        }
        const placeholder = `profiles:${path}`;
        const { error: updateError } = await supabase
          .from('profiles')
          .update({ cover_url: placeholder })
          .eq('id', user.id);
        if (updateError) {
          captureError(updateError, { context: 'update-cover-url' });
          throw new Error('Could not save cover photo. Please try again.');
        }
        const { data: signed } = await supabase.storage
          .from('profiles')
          .createSignedUrl(path, 60 * 60 * 24 * 365);
        if (!signed?.signedUrl) throw new Error('Could not generate cover URL. Please try again.');
        set((s) => ({
          profile: s.profile ? { ...s.profile, coverUrl: signed.signedUrl } : s.profile,
        }));
      },

      removeCover: async (): Promise<void> => {
        const { user } = useAuthStore.getState();
        if (!user) return;
        await supabase.storage.from('profiles').remove([`${user.id}/cover`]);
        await supabase.from('profiles').update({ cover_url: null }).eq('id', user.id);
        forgetSignedPhoto(user.id, 'cover');
        set((s) => ({ profile: s.profile ? { ...s.profile, coverUrl: undefined } : s.profile }));
      },

      setHouseId: (houseId): void => {
        set({ houseId });
        const userId = useAuthStore.getState().user?.id;
        if (userId) cacheHouseId(userId, houseId).catch(() => {});
      },

      reloadMembership: async (): Promise<void> => {
        const { user } = useAuthStore.getState();
        if (!user) return;
        const memberData = await fetchMemberData(user.id);
        set({
          houseId: memberData.houseId,
          role: memberData.role,
          permissions: memberData.permissions,
        });
      },

      leaveHouse: async (newOwnerUserId?: string): Promise<void> => {
        const { user, houseId, profile } = useAuthStore.getState();
        if (!user || !houseId) return;

        // A chosen successor is user input headed for a `uuid` RPC parameter —
        // validate it first so malformed input fails here with a clear message
        // instead of as an opaque database error.
        let successor: string | null = null;
        if (newOwnerUserId != null) {
          const parsed = uuidSchema.safeParse(newOwnerUserId);
          if (!parsed.success) {
            throw new Error('Please choose a valid housemate to take over.');
          }
          successor = parsed.data;
        }

        // Leave through the RPC so ownership is transferred (or the empty house
        // removed) atomically — a bare delete could leave the house with no
        // owner, or orphan it entirely. Scope it to the active house so a member
        // of several houses always leaves the right one. If it fails (including
        // a rejected promise), surface the error and leave local state intact:
        // the user is still in the house, so we must not clear it or unregister
        // their notifications.
        try {
          const { error: leaveError } = await supabase.rpc('leave_house', {
            p_house_id: houseId,
            p_new_owner: successor,
          });
          if (leaveError) throw leaveError;
        } catch (leaveErr) {
          captureError(leaveErr, { context: 'leave-house', houseId, userId: user.id });
          throw new Error('Could not leave the house. Please try again.');
        }

        // Only now that the leave has succeeded, snapshot the departing member
        // so the house can still show "Alex (left)" on their past bills and
        // messages. Best-effort — a failure here must not undo a successful
        // leave. If the house was empty it is now deleted, so this upsert simply
        // no-ops against the cascade; that is expected and harmless.
        try {
          const now = new Date().toISOString();
          const { error: snapshotError } = await supabase.from('former_members').upsert(
            {
              house_id: houseId,
              user_id: user.id,
              name: profile?.name ?? 'Housemate',
              avatar_color: profile?.avatarColor ?? null,
              left_reason: 'left',
              left_at: now,
              updated_at: now,
            },
            { onConflict: 'house_id,user_id' }
          );
          if (snapshotError) {
            captureError(snapshotError, {
              context: 'snapshot-former-member',
              houseId,
              userId: user.id,
            });
          }
        } catch (snapErr) {
          // Non-fatal — a thrown network/client failure should still be visible
          // in Sentry, but the leave already succeeded.
          captureError(snapErr, { context: 'snapshot-former-member', houseId, userId: user.id });
        }

        // Unregister push tokens so ex-housemates don't receive stale notifications
        unregisterPushToken(user.id, houseId);
        unregisterWebPush(user.id, houseId);
        await clearCachedHouseId(user.id).catch(() => {});
        set({ houseId: null, role: null, permissions: DEFAULT_PERMISSIONS });
      },

      deleteAccount: async (): Promise<void> => {
        const { session, user, houseId } = useAuthStore.getState();
        if (!session || !user) throw new Error('Not signed in.');
        // Unregister push tokens before deletion
        if (houseId) {
          unregisterPushToken(user.id, houseId);
          unregisterWebPush(user.id, houseId);
        }
        const supabaseUrl = (supabase as unknown as { supabaseUrl: string }).supabaseUrl;
        const res = await fetch(`${supabaseUrl}/functions/v1/delete-account`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(
            body.error ??
              'Could not delete account. Please try again or contact support@housemates.app.'
          );
        }
        // Clear all local state — the auth user is now gone server-side
        await clearCachedHouseId(user.id).catch(() => {});
        set({
          user: null,
          session: null,
          profile: null,
          houseId: null,
          role: null,
          permissions: DEFAULT_PERMISSIONS,
        });
      },

      acceptUpdatedTerms: async (): Promise<void> => {
        const { user } = useAuthStore.getState();
        if (!user) return;
        set({ isLoading: true });
        const { error } = await supabase.from('user_consents').insert({
          user_id: user.id,
          terms_version: CURRENT_TERMS_VERSION,
          platform: Platform.OS,
        });
        if (error) {
          captureError(error, { context: 'accept-updated-terms', userId: user.id });
          set({ isLoading: false });
          throw new Error('Could not record acceptance. Please try again.');
        }
        recentlyConsentedUserId = user.id;
        set({ needsTermsAcceptance: false, isLoading: false });
      },

      clearError: (): void => {
        set({ error: null });
      },
      clearPasswordRecovery: (): void => {
        set({ isPasswordRecovery: false });
      },
    }),
    { name: 'auth-store' }
  )
);

// Supabase Storage recommended pattern for Expo/React Native:
// upload as ArrayBuffer with explicit contentType.
// base64 string from expo-image-picker may include a data URL prefix on web
// (e.g. "data:image/jpeg;base64,....") — strip it before decoding.
async function resolveUploadData(
  uri: string,
  mimeType: string,
  base64?: string | null
): Promise<{ buffer: ArrayBuffer; contentType: string }> {
  if (base64) {
    const raw = base64.includes(',') ? base64.split(',')[1] : base64;
    const binary = atob(raw);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { buffer: bytes.buffer, contentType: mimeType };
  }
  // Fallback for native (uri is a stable file:// path there)
  const response = await fetch(uri);
  const blob = await response.blob();
  const buffer = await blob.arrayBuffer();
  return { buffer, contentType: blob.type || mimeType };
}

// Remembers a user who just completed the signup clickwrap in THIS app session.
// The user_consents row is written right after they agree, but an auth event can
// re-check the consent gate before that insert has committed (read-after-write) —
// or, on the email-verification flow, the insert can't happen until a session
// exists. Without this guard a brand-new user who already ticked the box would be
// shown the "please accept the terms" screen a second time. Reset on reload, where
// the persisted row becomes the source of truth again.
let recentlyConsentedUserId: string | null = null;

// Persist the clickwrap consent as legal evidence. Best-effort: the user genuinely
// agreed (recentlyConsentedUserId already guards the gate for this session), so a
// failed write only means they might be asked to re-accept on a future launch.
async function persistConsent(userId: string): Promise<void> {
  try {
    const { error } = await supabase
      .from('user_consents')
      .insert({ user_id: userId, terms_version: CURRENT_TERMS_VERSION, platform: Platform.OS });
    if (error) throw error;
  } catch (err) {
    captureError(err, { context: 'record-consent', userId });
  }
}

async function hasCurrentConsent(userId: string): Promise<boolean> {
  // Someone who just agreed this session passes the gate immediately, without
  // waiting on the insert to be readable.
  if (recentlyConsentedUserId === userId) return true;
  try {
    const { data, error } = await supabase
      .from('user_consents')
      .select('id')
      .eq('user_id', userId)
      .eq('terms_version', CURRENT_TERMS_VERSION);
    if (error) throw error;
    return Array.isArray(data) && data.length > 0;
  } catch {
    // If the check fails (network error etc.) require re-acceptance to be safe.
    return false;
  }
}

// Which photos a user has, from their latest deferred profile fetch, keyed by
// user id. Every caller that stores a deferred profile runs hydrateProfilePhotos()
// after it, so overlapping loads (start-up and a sign-in event) each fill the
// photo back in instead of the later one wiping it.
const pendingProfilePhotos = new Map<string, { avatar: boolean; cover: boolean }>();
// Signed photo links made this session, so a repeat load shows the photo at once.
const signedPhotoCache = new Map<string, { avatarUrl?: string; coverUrl?: string }>();

// Bumped when a photo is removed, so a signing request that started before the
// removal can't put the old photo back when it finishes.
const photoGeneration = new Map<string, number>();
const photoGen = (userId: string, kind: 'avatar' | 'cover'): number =>
  photoGeneration.get(`${userId}:${kind}`) ?? 0;

/** Drops a removed photo from the session cache so it can't be shown again. */
function forgetSignedPhoto(userId: string, kind: 'avatar' | 'cover'): void {
  photoGeneration.set(`${userId}:${kind}`, photoGen(userId, kind) + 1);
  const pending = pendingProfilePhotos.get(userId);
  if (pending) pendingProfilePhotos.set(userId, { ...pending, [kind]: false });
  const cached = signedPhotoCache.get(userId);
  if (!cached) return;
  const next = { ...cached };
  if (kind === 'avatar') delete next.avatarUrl;
  else delete next.coverUrl;
  signedPhotoCache.set(userId, next);
}

/**
 * Signs the profile photo URLs that fetchProfile({ deferPhotos: true }) skipped
 * and patches them into the stored profile. Runs after the profile is already in
 * the store, so the app opens one server round trip sooner and the photo
 * appears a moment later.
 */
async function hydrateProfilePhotos(userId: string): Promise<void> {
  const pending = pendingProfilePhotos.get(userId);
  if (!pending || (!pending.avatar && !pending.cover)) return;
  const avatarGen = photoGen(userId, 'avatar');
  const coverGen = photoGen(userId, 'cover');
  try {
    const [avatarSigned, coverSigned] = await Promise.all([
      pending.avatar
        ? supabase.storage.from('profiles').createSignedUrl(`${userId}/avatar`, 60 * 60 * 24 * 365)
        : Promise.resolve(null),
      pending.cover
        ? supabase.storage.from('profiles').createSignedUrl(`${userId}/cover`, 60 * 60 * 24 * 365)
        : Promise.resolve(null),
    ]);
    if (avatarSigned?.error) {
      captureError(avatarSigned.error, { context: 'fetch-profile-avatar-url', userId });
    }
    if (coverSigned?.error) {
      captureError(coverSigned.error, { context: 'fetch-profile-cover-url', userId });
    }
    // Skip a photo that was removed while its link was being made.
    const avatarUrl =
      photoGen(userId, 'avatar') === avatarGen ? avatarSigned?.data?.signedUrl : undefined;
    const coverUrl =
      photoGen(userId, 'cover') === coverGen ? coverSigned?.data?.signedUrl : undefined;
    signedPhotoCache.set(userId, {
      ...signedPhotoCache.get(userId),
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(coverUrl ? { coverUrl } : {}),
    });
    const current = useAuthStore.getState().profile;
    // Signed out or switched account meanwhile — drop the result.
    if (!current || current.id !== userId) return;
    useAuthStore.setState({
      profile: {
        ...current,
        avatarUrl: avatarUrl ?? current.avatarUrl,
        coverUrl: coverUrl ?? current.coverUrl,
      },
    });
  } catch (err) {
    captureError(err, { context: 'hydrate-profile-photos', userId });
  }
}

async function fetchProfile(
  userId: string,
  userMeta?: Record<string, unknown>,
  opts: { deferPhotos?: boolean } = {}
): Promise<Profile | null> {
  try {
    const { data } = await supabase
      .from('profiles')
      .select('id, name, avatar_color, avatar_url, cover_url')
      .eq('id', userId)
      .maybeSingle();

    if (data && opts.deferPhotos) {
      // Return the profile now; hydrateProfilePhotos() signs the photo URLs once
      // the caller has stored it, so app start isn't held up by the extra call.
      const photos = { avatar: !!data.avatar_url, cover: !!data.cover_url };
      pendingProfilePhotos.set(userId, photos);
      const cached = signedPhotoCache.get(userId);
      return {
        id: data.id,
        name: data.name,
        avatarColor: data.avatar_color,
        avatarUrl: photos.avatar ? cached?.avatarUrl : undefined,
        coverUrl: photos.cover ? cached?.coverUrl : undefined,
      };
    }

    if (data) {
      // Generate fresh signed URLs so photos work regardless of bucket public flag.
      // The DB value may be a placeholder ('profiles:userId/avatar'), a legacy URL,
      // or anything truthy — we only care that a file was uploaded, not the stored value.
      const [avatarSigned, coverSigned] = await Promise.all([
        data.avatar_url
          ? supabase.storage
              .from('profiles')
              .createSignedUrl(`${userId}/avatar`, 60 * 60 * 24 * 365)
          : Promise.resolve(null),
        data.cover_url
          ? supabase.storage.from('profiles').createSignedUrl(`${userId}/cover`, 60 * 60 * 24 * 365)
          : Promise.resolve(null),
      ]);
      if (avatarSigned?.error) {
        captureError(avatarSigned.error, { context: 'fetch-profile-avatar-url', userId });
      }
      if (coverSigned?.error) {
        captureError(coverSigned.error, { context: 'fetch-profile-cover-url', userId });
      }
      const avatarUrl = avatarSigned?.data?.signedUrl;
      const coverUrl = coverSigned?.data?.signedUrl;
      return { id: data.id, name: data.name, avatarColor: data.avatar_color, avatarUrl, coverUrl };
    }

    // Profile row missing — create it from auth metadata so the app works immediately
    if (!userMeta) return null;
    const name = (userMeta.name as string) || (userMeta.full_name as string) || 'You';
    const avatarColor = (userMeta.avatar_color as string) || '#6366f1';

    await supabase.from('profiles').upsert({ id: userId, name, avatar_color: avatarColor });
    return { id: userId, name, avatarColor };
  } catch (err) {
    captureError(err, { context: 'fetch-profile', userId });
    return null;
  }
}

interface MemberRow {
  house_id: string | null;
  role: string | null;
  permissions: unknown;
  /** Embedded house (null when the house row no longer exists). */
  houses?: { id: string } | { id: string }[] | null;
}

async function fetchMemberData(
  userId: string
): Promise<{ houseId: string | null; role: MemberRole | null; permissions: MemberPermissions }> {
  // Order by joined_at DESC so the most recently joined house wins when a user
  // belongs to multiple houses (e.g. left one and joined another).
  // The embedded `houses(id)` checks the house still exists in the same
  // request, instead of a second round trip before the app can start loading.
  const { data, error } = await supabase
    .from('house_members')
    .select('house_id, role, permissions, houses(id)')
    .eq('user_id', userId)
    .order('joined_at', { ascending: false })
    .limit(1);

  const row = data?.[0] as MemberRow | undefined;

  if (!error && row?.house_id) {
    // Verify the house still exists — a stale house_members row (e.g. from a
    // deleted test house) would otherwise put the user into a nameless ghost house.
    // `houses` comes back null when the house row is gone.
    let houseExists: boolean;
    if (row.houses !== undefined) {
      houseExists = row.houses !== null;
    } else {
      // Response without the embed — fall back to a direct check.
      const { data: houseCheck } = await supabase
        .from('houses')
        .select('id')
        .eq('id', row.house_id)
        .maybeSingle();
      houseExists = !!houseCheck;
    }

    if (!houseExists) {
      // Ghost house — delete the stale membership and clear cache so the user
      // lands on house-setup instead of a broken dashboard.
      await supabase
        .from('house_members')
        .delete()
        .eq('user_id', userId)
        .eq('house_id', row.house_id);
      await clearCachedHouseId(userId);
      return { houseId: null, role: null, permissions: DEFAULT_PERMISSIONS };
    }

    await cacheHouseId(userId, row.house_id);
    return {
      houseId: row.house_id,
      role: (row.role as MemberRole) ?? 'member',
      permissions: { ...DEFAULT_PERMISSIONS, ...(row.permissions as Partial<MemberPermissions>) },
    };
  }

  // DB query failed or returned nothing — try the local cache first
  const cached = await getCachedHouseId(userId);
  if (cached) {
    return { houseId: cached, role: null, permissions: DEFAULT_PERMISSIONS };
  }

  // role/permissions columns may not exist yet — fall back to house_id only
  const { data: fb } = await supabase
    .from('house_members')
    .select('house_id')
    .eq('user_id', userId)
    .order('joined_at', { ascending: false })
    .limit(1);

  const fbHouseId = fb?.[0]?.house_id ?? null;
  if (fbHouseId) await cacheHouseId(userId, fbHouseId);

  return { houseId: fbHouseId, role: null, permissions: DEFAULT_PERMISSIONS };
}
