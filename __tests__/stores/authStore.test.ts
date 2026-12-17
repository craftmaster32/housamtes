/**
 * QA — authStore (riskiest untested actions)
 *
 * Covers the auth + data-deleting actions flagged in QUALITY_BASELINE.md:
 *   signIn         — credential errors are sanitized; state fully populated on success
 *   signUp         — duplicate email sanitized; email-verification path saves pendingEmail
 *   signOut        — local state is cleared even when the server call fails,
 *                    and push tokens are unregistered first
 *   changePassword — re-authenticates, enforces password policy, signs out other devices
 *   leaveHouse     — leaves via the owner-safe RPC and clears house state + push tokens
 *   deleteAccount  — irreversible: guards when signed out, preserves state on server
 *                    failure, clears everything on success
 */

import type { Session, User } from '@supabase/supabase-js';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ok, fail } from '../__helpers__/supabaseMock';

// ── Module mocks ─────────────────────────────────────────────────────────────────────

const mockFrom = jest.fn();
const mockRpc = jest.fn();
const mockAuth = {
  signInWithPassword: jest.fn(),
  signUp: jest.fn(),
  signOut: jest.fn(),
  updateUser: jest.fn(),
  resend: jest.fn(),
  verifyOtp: jest.fn(),
  onAuthStateChange: jest.fn(),
  getSession: jest.fn(),
  startAutoRefresh: jest.fn(),
  stopAutoRefresh: jest.fn(),
};
interface StorageChainMock {
  createSignedUrl: (
    ...args: unknown[]
  ) => Promise<{ data: { signedUrl: string } | null; error: Error | null }>;
  upload: (...args: unknown[]) => Promise<{ error: Error | null }>;
  remove: (...args: unknown[]) => Promise<{ error: Error | null }>;
}
const mockStorageFrom = jest.fn<StorageChainMock, []>(() => ({
  createSignedUrl: jest.fn(async () => ({ data: null, error: null })),
  upload: jest.fn(async () => ({ error: null })),
  remove: jest.fn(async () => ({ error: null })),
}));

jest.mock('@lib/supabase', () => ({
  supabase: {
    supabaseUrl: 'https://unit-test.supabase.co',
    from: (...a: unknown[]): unknown => mockFrom(...a),
    rpc: (...a: unknown[]): unknown => mockRpc(...a),
    // Delegate lazily — jest hoists this factory above the const declarations,
    // so referencing mockAuth directly here would capture undefined.
    auth: {
      signInWithPassword: (...a: unknown[]): unknown => mockAuth.signInWithPassword(...a),
      signUp: (...a: unknown[]): unknown => mockAuth.signUp(...a),
      signOut: (...a: unknown[]): unknown => mockAuth.signOut(...a),
      updateUser: (...a: unknown[]): unknown => mockAuth.updateUser(...a),
      resend: (...a: unknown[]): unknown => mockAuth.resend(...a),
      verifyOtp: (...a: unknown[]): unknown => mockAuth.verifyOtp(...a),
      onAuthStateChange: (...a: unknown[]): unknown => mockAuth.onAuthStateChange(...a),
      getSession: (...a: unknown[]): unknown => mockAuth.getSession(...a),
      startAutoRefresh: (...a: unknown[]): unknown => mockAuth.startAutoRefresh(...a),
      stopAutoRefresh: (...a: unknown[]): unknown => mockAuth.stopAutoRefresh(...a),
    },
    storage: { from: (): unknown => mockStorageFrom() },
    channel: jest.fn(() => ({ on: jest.fn().mockReturnThis(), subscribe: jest.fn() })),
    removeChannel: jest.fn(),
  },
}));

const mockRegisterPushToken = jest.fn();
const mockUnregisterPushToken = jest.fn();
jest.mock('@lib/notifications', () => ({
  registerPushToken: (...a: unknown[]): unknown => mockRegisterPushToken(...a),
  unregisterPushToken: (...a: unknown[]): unknown => mockUnregisterPushToken(...a),
}));

const mockRegisterWebPush = jest.fn();
const mockUnregisterWebPush = jest.fn();
jest.mock('@lib/webPush', () => ({
  registerWebPush: (...a: unknown[]): unknown => mockRegisterWebPush(...a),
  unregisterWebPush: (...a: unknown[]): unknown => mockUnregisterWebPush(...a),
}));

jest.mock('@lib/errorTracking', () => ({
  identifyUser: jest.fn(),
  clearUser: jest.fn(),
  captureError: jest.fn(),
}));

jest.mock('expo-secure-store', () => ({
  setItemAsync: jest.fn(async () => undefined),
  getItemAsync: jest.fn(async () => null),
  deleteItemAsync: jest.fn(async () => undefined),
}));

import { useAuthStore, DEFAULT_PERMISSIONS } from '@stores/authStore';

// ── Helpers ──────────────────────────────────────────────────────────────────────────────

const fakeUser = (id = 'u1'): User =>
  ({ id, email: 'alice@example.com', user_metadata: {} }) as unknown as User;

const fakeSession = (userId = 'u1'): Session =>
  ({ access_token: 'test-access-token', user: fakeUser(userId) }) as unknown as Session;

/** Route supabase.from(table) to per-table mock chains. */
function mockTables(map: Record<string, unknown>): void {
  mockFrom.mockImplementation((table: string) => map[table] ?? ok(null));
}

/** Standard happy-path DB responses for a signed-in member of house h1. */
function mockMemberOfHouse(): void {
  mockTables({
    profiles: ok({
      id: 'u1',
      name: 'Alice',
      avatar_color: '#6366f1',
      avatar_url: null,
      cover_url: null,
    }),
    house_members: ok([{ house_id: 'h1', role: 'admin', permissions: { bills: true } }]),
    houses: ok({ id: 'h1' }),
    user_consents: ok([{ id: 'c1' }]),
  });
}

/**
 * Auth-state changes now run their DB work on a deferred tick (setTimeout 0) to
 * avoid deadlocking Supabase's internal auth lock. Await this after firing the
 * onAuthStateChange callback so those handlers have run.
 */
function flushDeferred(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function resetStore(): void {
  useAuthStore.setState({
    user: null,
    session: null,
    profile: null,
    houseId: null,
    role: null,
    permissions: DEFAULT_PERMISSIONS,
    isLoading: false,
    error: null,
    pendingEmail: null,
    pendingSignupPassword: null,
    pendingSignupName: null,
    pendingSignupAvatarColor: null,
    isPasswordRecovery: false,
    needsTermsAcceptance: false,
  });
}

beforeEach(() => {
  resetStore();
  jest.clearAllMocks();
  mockTables({});
  mockRpc.mockResolvedValue({ data: null, error: null });
});

// ────────────────────────────────────────────────────────────────────────────────
// signIn
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — signIn', () => {
  it('populates user, session, profile and house membership on success', async () => {
    mockAuth.signInWithPassword.mockResolvedValue({
      data: { user: fakeUser(), session: fakeSession() },
      error: null,
    });
    mockMemberOfHouse();

    await useAuthStore.getState().signIn('alice@example.com', 'Password1');

    const s = useAuthStore.getState();
    expect(s.user?.id).toBe('u1');
    expect(s.session).not.toBeNull();
    expect(s.profile).toMatchObject({ id: 'u1', name: 'Alice' });
    expect(s.houseId).toBe('h1');
    expect(s.role).toBe('admin');
    expect(s.needsTermsAcceptance).toBe(false);
    expect(s.isLoading).toBe(false);
    expect(s.error).toBeNull();
    // Push registration must happen for house members
    expect(mockRegisterPushToken).toHaveBeenCalledWith('u1', 'h1');
  });

  it('sanitizes invalid credentials — never leaks the raw Supabase message', async () => {
    mockAuth.signInWithPassword.mockResolvedValue({
      data: {},
      error: new Error('Invalid login credentials'),
    });

    await expect(useAuthStore.getState().signIn('alice@example.com', 'wrong')).rejects.toThrow(
      'Incorrect email or password'
    );

    const s = useAuthStore.getState();
    expect(s.error).toBe('Incorrect email or password');
    expect(s.user).toBeNull();
    expect(s.isLoading).toBe(false);
  });

  it('maps network failures to a plain-English connection message', async () => {
    mockAuth.signInWithPassword.mockRejectedValue(new Error('Network request failed'));

    await expect(useAuthStore.getState().signIn('alice@example.com', 'Password1')).rejects.toThrow(
      'Connection error. Check your internet and try again'
    );

    expect(useAuthStore.getState().user).toBeNull();
  });

  it('surfaces the unverified-email case with clear instructions', async () => {
    mockAuth.signInWithPassword.mockResolvedValue({
      data: {},
      error: new Error('Email not confirmed'),
    });

    await expect(useAuthStore.getState().signIn('alice@example.com', 'Password1')).rejects.toThrow(
      'Please verify your email before signing in'
    );
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// signUp
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — signUp', () => {
  it('sanitizes the duplicate-email error', async () => {
    mockAuth.signUp.mockResolvedValue({
      data: {},
      error: new Error('User already registered'),
    });

    await expect(
      useAuthStore.getState().signUp('alice@example.com', 'Password1', 'Alice', '#fff')
    ).rejects.toThrow('An account with this email already exists');

    expect(useAuthStore.getState().user).toBeNull();
  });

  it('returns needsVerification and stores pendingEmail when confirmation is required', async () => {
    // session: null ⇒ Supabase requires email verification before sign-in
    mockAuth.signUp.mockResolvedValue({
      data: { user: fakeUser(), session: null },
      error: null,
    });
    mockTables({ user_consents: ok(null) });

    const result = await useAuthStore
      .getState()
      .signUp('alice@example.com', 'Password1', 'Alice', '#fff');

    expect(result).toEqual({ needsVerification: true });
    const s = useAuthStore.getState();
    expect(s.pendingEmail).toBe('alice@example.com');
    expect(s.user).toBeNull(); // not signed in until verified
    expect(s.isLoading).toBe(false);
  });

  it('remembers the name, password and avatar colour so a typo can be corrected without retyping them', async () => {
    mockAuth.signUp.mockResolvedValue({
      data: { user: fakeUser(), session: null },
      error: null,
    });

    await useAuthStore.getState().signUp('alise@example.com', 'Password1', 'Alice', '#fff');

    const s = useAuthStore.getState();
    expect(s.pendingSignupPassword).toBe('Password1');
    expect(s.pendingSignupName).toBe('Alice');
    expect(s.pendingSignupAvatarColor).toBe('#fff');
  });

  it('clears the remembered signup details once no verification is needed', async () => {
    useAuthStore.setState({
      pendingSignupPassword: 'Stale1',
      pendingSignupName: 'Stale',
      pendingSignupAvatarColor: '#000',
    });
    mockMemberOfHouse();
    mockAuth.signUp.mockResolvedValue({
      data: { user: fakeUser(), session: fakeSession() },
      error: null,
    });

    await useAuthStore.getState().signUp('alice@example.com', 'Password1', 'Alice', '#6366f1');

    const s = useAuthStore.getState();
    expect(s.pendingSignupPassword).toBeNull();
    expect(s.pendingSignupName).toBeNull();
    expect(s.pendingSignupAvatarColor).toBeNull();
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// correctPendingEmail
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — correctPendingEmail', () => {
  it('re-submits signUp against the corrected address using the remembered name and password', async () => {
    useAuthStore.setState({
      pendingEmail: 'alise@example.com',
      pendingSignupPassword: 'Password1',
      pendingSignupName: 'Alice',
      pendingSignupAvatarColor: '#fff',
    });
    mockAuth.signUp.mockResolvedValue({
      data: { user: fakeUser(), session: null },
      error: null,
    });

    const result = await useAuthStore.getState().correctPendingEmail('alice@example.com');

    expect(result).toEqual({ needsVerification: true });
    expect(mockAuth.signUp).toHaveBeenCalledWith({
      email: 'alice@example.com',
      password: 'Password1',
      options: { data: { name: 'Alice', avatar_color: '#fff' } },
    });
    expect(useAuthStore.getState().pendingEmail).toBe('alice@example.com');
  });

  it('rejects a malformed email before calling Supabase', async () => {
    useAuthStore.setState({
      pendingSignupPassword: 'Password1',
      pendingSignupName: 'Alice',
    });

    await expect(useAuthStore.getState().correctPendingEmail('not-an-email')).rejects.toThrow();
    expect(mockAuth.signUp).not.toHaveBeenCalled();
  });

  it('refuses to run when the original name/password were never remembered (e.g. app restart)', async () => {
    useAuthStore.setState({ pendingSignupPassword: null, pendingSignupName: null });

    await expect(useAuthStore.getState().correctPendingEmail('alice@example.com')).rejects.toThrow(
      'Please go back and sign up again.'
    );
    expect(mockAuth.signUp).not.toHaveBeenCalled();
  });

  it('persists the corrected email so a restart restores it rather than the typo (deferred-storage)', async () => {
    await AsyncStorage.clear();

    useAuthStore.setState({
      pendingEmail: 'alise@example.com',
      pendingSignupPassword: 'Password1',
      pendingSignupName: 'Alice',
      pendingSignupAvatarColor: '#fff',
    });
    mockAuth.signUp.mockResolvedValue({
      data: { user: fakeUser(), session: null },
      error: null,
    });

    // Correct the typo — savePendingEmail is now awaited, so the write completes
    // before correctPendingEmail resolves. A second out-of-order write cannot win.
    await useAuthStore.getState().correctPendingEmail('alice@example.com');
    expect(useAuthStore.getState().pendingEmail).toBe('alice@example.com');

    // Simulate a restart: wipe in-memory state and run initialize() so it reads
    // pendingEmail back from AsyncStorage.
    resetStore();
    mockAuth.onAuthStateChange.mockReturnValue({
      data: { subscription: { unsubscribe: jest.fn() } },
    });
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });

    await useAuthStore.getState().initialize();

    // The corrected email must survive the restart — not the original typo.
    expect(useAuthStore.getState().pendingEmail).toBe('alice@example.com');
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// signOut
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — signOut', () => {
  it('clears all local auth state on success', async () => {
    useAuthStore.setState({
      user: fakeUser(),
      session: fakeSession(),
      houseId: 'h1',
      role: 'member',
      pendingEmail: 'x@y.z',
    });
    mockAuth.signOut.mockResolvedValue({ error: null });

    await useAuthStore.getState().signOut();

    const s = useAuthStore.getState();
    expect(s.user).toBeNull();
    expect(s.session).toBeNull();
    expect(s.profile).toBeNull();
    expect(s.houseId).toBeNull();
    expect(s.role).toBeNull();
    expect(s.pendingEmail).toBeNull();
    expect(s.permissions).toEqual(DEFAULT_PERMISSIONS);
  });

  it('still logs the user out locally when the server call fails (expired token)', async () => {
    useAuthStore.setState({ user: fakeUser(), session: fakeSession(), houseId: 'h1' });
    mockAuth.signOut.mockRejectedValue(new Error('token expired'));

    await useAuthStore.getState().signOut();

    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().session).toBeNull();
  });

  it('unregisters push tokens before clearing state so the IDs are still known', async () => {
    useAuthStore.setState({ user: fakeUser(), session: fakeSession(), houseId: 'h1' });
    mockAuth.signOut.mockResolvedValue({ error: null });

    await useAuthStore.getState().signOut();

    expect(mockUnregisterPushToken).toHaveBeenCalledWith('u1', 'h1');
    expect(mockUnregisterWebPush).toHaveBeenCalledWith('u1', 'h1');
  });

  it('clears the password-recovery flag so the user is not trapped on reset-password', async () => {
    // The forgot-password (OTP) flow triggers a PASSWORD_RECOVERY event, then
    // resets the password and signs out itself. Sign-out must clear the flag or
    // the navigation guard force-redirects the user to the reset-password screen.
    useAuthStore.setState({ user: fakeUser(), session: fakeSession(), isPasswordRecovery: true });
    mockAuth.signOut.mockResolvedValue({ error: null });

    await useAuthStore.getState().signOut();

    expect(useAuthStore.getState().isPasswordRecovery).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// changePassword
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — changePassword', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: fakeUser(), session: fakeSession() });
  });

  it('throws when not signed in', async () => {
    resetStore();

    await expect(useAuthStore.getState().changePassword('old', 'NewPassword1')).rejects.toThrow(
      'Not signed in.'
    );
  });

  it('rejects when the current password is wrong — password is NOT changed', async () => {
    mockAuth.signInWithPassword.mockResolvedValue({
      data: {},
      error: new Error('Invalid login credentials'),
    });

    await expect(
      useAuthStore.getState().changePassword('wrong-current', 'NewPassword1')
    ).rejects.toThrow('Current password is incorrect.');

    expect(mockAuth.updateUser).not.toHaveBeenCalled();
  });

  it.each([
    ['short', 'Ab1', 'Password must be at least 8 characters.'],
    ['no uppercase', 'lowercase1', 'Password must include at least one uppercase letter.'],
    ['no number', 'NoNumberHere', 'Password must include at least one number.'],
  ])('enforces password policy — %s', async (_label, weak, message) => {
    mockAuth.signInWithPassword.mockResolvedValue({ data: {}, error: null });

    await expect(useAuthStore.getState().changePassword('Current1', weak)).rejects.toThrow(message);
    expect(mockAuth.updateUser).not.toHaveBeenCalled();
  });

  it('updates the password and signs out all other devices on success', async () => {
    mockAuth.signInWithPassword.mockResolvedValue({ data: {}, error: null });
    mockAuth.updateUser.mockResolvedValue({ error: null });
    mockAuth.signOut.mockResolvedValue({ error: null });

    await useAuthStore.getState().changePassword('Current1', 'NewPassword1');

    expect(mockAuth.updateUser).toHaveBeenCalledWith({ password: 'NewPassword1' });
    expect(mockAuth.signOut).toHaveBeenCalledWith({ scope: 'others' });
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// leaveHouse
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — leaveHouse', () => {
  it('is a no-op when the user has no house', async () => {
    useAuthStore.setState({ user: fakeUser(), houseId: null });

    await useAuthStore.getState().leaveHouse();

    expect(mockFrom).not.toHaveBeenCalled();
    expect(mockUnregisterPushToken).not.toHaveBeenCalled();
  });

  it('leaves via the RPC (owner-safe) and clears house state + push tokens', async () => {
    useAuthStore.setState({
      user: fakeUser(),
      houseId: 'h1',
      role: 'member',
      permissions: { ...DEFAULT_PERMISSIONS, bills: false },
    });
    mockTables({ former_members: ok(null) });

    await useAuthStore.getState().leaveHouse();

    // Membership removal goes through the RPC so ownership transfer / empty-house
    // cleanup happens atomically server-side.
    expect(mockRpc).toHaveBeenCalledWith('leave_house', { p_house_id: 'h1', p_new_owner: null });
    expect(mockUnregisterPushToken).toHaveBeenCalledWith('u1', 'h1');
    expect(mockUnregisterWebPush).toHaveBeenCalledWith('u1', 'h1');
    const s = useAuthStore.getState();
    expect(s.houseId).toBeNull();
    expect(s.role).toBeNull();
    expect(s.permissions).toEqual(DEFAULT_PERMISSIONS);
    // The account itself must survive leaving a house
    expect(s.user?.id).toBe('u1');
  });

  it('snapshots the departing member into former_members so history keeps their name', async () => {
    useAuthStore.setState({
      user: fakeUser(),
      houseId: 'h1',
      role: 'member',
      profile: { id: 'u1', name: 'Alice', avatarColor: '#6366f1' },
    });
    mockTables({ house_members: ok(null), former_members: ok(null) });

    await useAuthStore.getState().leaveHouse();

    expect(mockFrom).toHaveBeenCalledWith('former_members');
  });

  it('surfaces the error and keeps house state when the leave RPC fails', async () => {
    useAuthStore.setState({
      user: fakeUser(),
      houseId: 'h1',
      role: 'owner',
      permissions: { ...DEFAULT_PERMISSIONS },
    });
    mockTables({ former_members: ok(null) });
    mockRpc.mockResolvedValue({ data: null, error: new Error('network down') });

    await expect(useAuthStore.getState().leaveHouse()).rejects.toThrow(
      'Could not leave the house. Please try again.'
    );

    // Still in the house — nothing cleared, no push unregistration on either path.
    const s = useAuthStore.getState();
    expect(s.houseId).toBe('h1');
    expect(s.role).toBe('owner');
    expect(mockUnregisterPushToken).not.toHaveBeenCalled();
    expect(mockUnregisterWebPush).not.toHaveBeenCalled();
    // The "left" snapshot must not be written when the leave itself failed.
    expect(mockFrom).not.toHaveBeenCalledWith('former_members');
  });

  it('surfaces the error and keeps house state when the leave RPC rejects', async () => {
    useAuthStore.setState({
      user: fakeUser(),
      houseId: 'h1',
      role: 'owner',
      permissions: { ...DEFAULT_PERMISSIONS },
    });
    mockTables({ former_members: ok(null) });
    // A rejected promise (not just an { error } result) must be caught too.
    mockRpc.mockRejectedValue(new Error('connection reset'));

    await expect(useAuthStore.getState().leaveHouse()).rejects.toThrow(
      'Could not leave the house. Please try again.'
    );

    const s = useAuthStore.getState();
    expect(s.houseId).toBe('h1');
    expect(s.role).toBe('owner');
    expect(mockUnregisterPushToken).not.toHaveBeenCalled();
    expect(mockUnregisterWebPush).not.toHaveBeenCalled();
    expect(mockFrom).not.toHaveBeenCalledWith('former_members');
  });

  it('validates a chosen successor before calling the RPC', async () => {
    useAuthStore.setState({
      user: fakeUser(),
      houseId: 'h1',
      role: 'owner',
      permissions: { ...DEFAULT_PERMISSIONS },
    });

    await expect(useAuthStore.getState().leaveHouse('not-a-uuid')).rejects.toThrow(
      'Please choose a valid housemate to take over.'
    );

    // Never reached the database with malformed input.
    expect(mockRpc).not.toHaveBeenCalled();
    expect(useAuthStore.getState().houseId).toBe('h1');
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// deleteAccount
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — deleteAccount', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  interface MockResponse {
    ok: boolean;
    json: () => Promise<unknown>;
  }
  const mockFetch = (ok: boolean, body?: unknown, jsonThrows = false): jest.Mock =>
    jest.fn(
      async (): Promise<MockResponse> => ({
        ok,
        json: async (): Promise<unknown> => {
          if (jsonThrows) throw new Error('no body');
          return body ?? {};
        },
      })
    );

  it('refuses when not signed in', async () => {
    await expect(useAuthStore.getState().deleteAccount()).rejects.toThrow('Not signed in.');
  });

  it('calls the delete-account Edge Function with the session token', async () => {
    useAuthStore.setState({ user: fakeUser(), session: fakeSession(), houseId: 'h1' });
    const fetchMock = mockFetch(true);
    global.fetch = fetchMock as unknown as typeof fetch;

    await useAuthStore.getState().deleteAccount();

    expect(fetchMock).toHaveBeenCalledWith(
      'https://unit-test.supabase.co/functions/v1/delete-account',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer test-access-token',
        }),
      })
    );
  });

  it('keeps the user signed in when the server rejects the deletion', async () => {
    useAuthStore.setState({ user: fakeUser(), session: fakeSession(), houseId: 'h1' });
    global.fetch = mockFetch(false, {
      error: 'House still has unsettled bills',
    }) as unknown as typeof fetch;

    await expect(useAuthStore.getState().deleteAccount()).rejects.toThrow(
      'House still has unsettled bills'
    );

    // Nothing was cleared — the account still exists server-side
    const s = useAuthStore.getState();
    expect(s.user?.id).toBe('u1');
    expect(s.session).not.toBeNull();
  });

  it('falls back to a plain-English message when the server returns no body', async () => {
    useAuthStore.setState({ user: fakeUser(), session: fakeSession() });
    global.fetch = mockFetch(false, undefined, true) as unknown as typeof fetch;

    await expect(useAuthStore.getState().deleteAccount()).rejects.toThrow(
      'Could not delete account. Please try again or contact support@housemates.app.'
    );
  });

  it('clears every piece of local state after a successful deletion', async () => {
    useAuthStore.setState({
      user: fakeUser(),
      session: fakeSession(),
      houseId: 'h1',
      role: 'owner',
    });
    global.fetch = mockFetch(true) as unknown as typeof fetch;

    await useAuthStore.getState().deleteAccount();

    const s = useAuthStore.getState();
    expect(s.user).toBeNull();
    expect(s.session).toBeNull();
    expect(s.profile).toBeNull();
    expect(s.houseId).toBeNull();
    expect(s.role).toBeNull();
    expect(s.permissions).toEqual(DEFAULT_PERMISSIONS);
    expect(mockUnregisterPushToken).toHaveBeenCalledWith('u1', 'h1');
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// signUp — happy paths
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — signUp success', () => {
  it('signs the user straight in when no email confirmation is required', async () => {
    mockMemberOfHouse();
    mockAuth.signUp.mockResolvedValue({
      data: { user: fakeUser(), session: fakeSession() },
      error: null,
    });

    const result = await useAuthStore
      .getState()
      .signUp('alice@example.com', 'Password1', 'Alice', '#6366f1');

    expect(result).toEqual({ needsVerification: false });
    const s = useAuthStore.getState();
    expect(s.user?.id).toBe('u1');
    expect(s.session).not.toBeNull();
    expect(s.profile?.name).toBe('Alice');
    expect(s.isLoading).toBe(false);
    expect(s.error).toBeNull();
  });

  it('records terms consent for the new account', async () => {
    const consentChain = ok(null);
    mockFrom.mockImplementation((table: string) =>
      table === 'user_consents'
        ? consentChain
        : ({
            profiles: ok({
              id: 'u1',
              name: 'Alice',
              avatar_color: '#6366f1',
              avatar_url: null,
              cover_url: null,
            }),
            house_members: ok([{ house_id: 'h1', role: 'admin', permissions: { bills: true } }]),
            houses: ok({ id: 'h1' }),
          }[table] ?? ok(null))
    );
    mockAuth.signUp.mockResolvedValue({
      data: { user: fakeUser(), session: fakeSession() },
      error: null,
    });

    await useAuthStore.getState().signUp('alice@example.com', 'Password1', 'Alice', '#6366f1');

    expect(mockFrom).toHaveBeenCalledWith('user_consents');
    expect(consentChain.insert).toHaveBeenCalledWith({
      user_id: 'u1',
      terms_version: expect.any(String),
      platform: expect.any(String),
    });
  });

  it('does not gate a straight-in signup on the terms it just recorded', async (): Promise<void> => {
    // Even if the just-written consent row isn't yet readable (read-after-write),
    // the account that completed the clickwrap must land straight in, not on the
    // re-accept screen.
    mockFrom.mockImplementation((table: string) =>
      table === 'user_consents'
        ? ok(null) // insert ok; a follow-up read would find nothing yet
        : ({
            profiles: ok({
              id: 'u3',
              name: 'Cara',
              avatar_color: '#6366f1',
              avatar_url: null,
              cover_url: null,
            }),
            house_members: ok([]),
            houses: ok(null),
          }[table] ?? ok(null))
    );
    mockAuth.signUp.mockResolvedValue({
      data: { user: fakeUser('u3'), session: fakeSession('u3') },
      error: null,
    });

    await useAuthStore.getState().signUp('cara@example.com', 'Password1', 'Cara', '#6366f1');

    expect(useAuthStore.getState().needsTermsAcceptance).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// resendVerification
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — resendVerification', () => {
  it('asks Supabase to resend the signup email', async () => {
    mockAuth.resend.mockResolvedValue({ error: null });

    await useAuthStore.getState().resendVerification('alice@example.com');

    expect(mockAuth.resend).toHaveBeenCalledWith({ type: 'signup', email: 'alice@example.com' });
  });

  it('throws a plain-English error when the resend fails', async () => {
    mockAuth.resend.mockResolvedValue({ error: new Error('rate limit') });

    await expect(useAuthStore.getState().resendVerification('alice@example.com')).rejects.toThrow(
      'Could not resend. Please try again.'
    );
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// verifyEmailOtp
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — verifyEmailOtp', () => {
  it('verifies the signup code and signs the user in on success', async (): Promise<void> => {
    mockMemberOfHouse();
    mockAuth.verifyOtp.mockResolvedValue({
      data: { user: fakeUser(), session: fakeSession() },
      error: null,
    });
    useAuthStore.setState({
      pendingEmail: 'alice@example.com',
      pendingSignupPassword: 'Password1',
      pendingSignupName: 'Alice',
      pendingSignupAvatarColor: '#fff',
    });

    await useAuthStore.getState().verifyEmailOtp('alice@example.com', '123456');

    expect(mockAuth.verifyOtp).toHaveBeenCalledWith({
      email: 'alice@example.com',
      token: '123456',
      type: 'signup',
    });
    const s = useAuthStore.getState();
    expect(s.user?.id).toBe('u1');
    expect(s.session).not.toBeNull();
    expect(s.pendingEmail).toBeNull();
    expect(s.pendingSignupPassword).toBeNull();
    expect(s.pendingSignupName).toBeNull();
    expect(s.pendingSignupAvatarColor).toBeNull();
    expect(s.isLoading).toBe(false);
    expect(s.error).toBeNull();
  });

  it('does not re-prompt a brand-new user for the terms after they verify their email', async (): Promise<void> => {
    // Regression: at signup the consent row can't be written yet (no session → RLS
    // blocks it), so the read here finds nothing. A freshly-verified signup must not
    // be sent to the "please accept the terms" screen — they just ticked the box.
    const consentChain = ok(null); // no persisted consent row yet
    mockFrom.mockImplementation((table: string) =>
      table === 'user_consents'
        ? consentChain
        : ({
            profiles: ok({
              id: 'u2',
              name: 'Bob',
              avatar_color: '#6366f1',
              avatar_url: null,
              cover_url: null,
            }),
            house_members: ok([]),
            houses: ok(null),
          }[table] ?? ok(null))
    );
    mockAuth.verifyOtp.mockResolvedValue({
      data: { user: fakeUser('u2'), session: fakeSession('u2') },
      error: null,
    });

    await useAuthStore.getState().verifyEmailOtp('bob@example.com', '123456');

    const s = useAuthStore.getState();
    expect(s.needsTermsAcceptance).toBe(false);
    // And the consent is now persisted (a session finally exists for the insert).
    expect(consentChain.insert).toHaveBeenCalledWith({
      user_id: 'u2',
      terms_version: expect.any(String),
      platform: expect.any(String),
    });
  });

  it('surfaces an invalid-code error and stays signed out when the code is wrong', async (): Promise<void> => {
    mockAuth.verifyOtp.mockResolvedValue({
      data: { user: null, session: null },
      error: new Error('Token has expired or is invalid'),
    });

    await expect(
      useAuthStore.getState().verifyEmailOtp('alice@example.com', '000000')
    ).rejects.toThrow('Invalid or expired code. Request a new one');

    const s = useAuthStore.getState();
    expect(s.user).toBeNull();
    expect(s.session).toBeNull();
    expect(s.isLoading).toBe(false);
    expect(s.error).toBe('Invalid or expired code. Request a new one');
  });

  it('rejects a malformed code before calling Supabase', async (): Promise<void> => {
    await expect(
      useAuthStore.getState().verifyEmailOtp('alice@example.com', '12')
    ).rejects.toThrow();
    expect(mockAuth.verifyOtp).not.toHaveBeenCalled();
  });

  it('treats an empty (no user/session) response as a failure, not a silent success', async (): Promise<void> => {
    mockAuth.verifyOtp.mockResolvedValue({
      data: { user: null, session: null },
      error: null,
    });

    await expect(
      useAuthStore.getState().verifyEmailOtp('alice@example.com', '123456')
    ).rejects.toThrow();

    const s = useAuthStore.getState();
    expect(s.user).toBeNull();
    expect(s.session).toBeNull();
    expect(s.isLoading).toBe(false);
    expect(s.error).not.toBeNull();
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// updateProfile / updateEmail
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — updateProfile', () => {
  it('is a no-op when signed out', async () => {
    await useAuthStore.getState().updateProfile('New Name');
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('saves the new name and updates the in-memory profile', async () => {
    useAuthStore.setState({
      user: fakeUser(),
      profile: { id: 'u1', name: 'Old', avatarColor: '#fff' },
    });
    mockTables({ profiles: ok(null) });

    await useAuthStore.getState().updateProfile('New Name');

    expect(useAuthStore.getState().profile?.name).toBe('New Name');
  });

  it('throws and leaves the profile untouched when the update fails', async () => {
    useAuthStore.setState({
      user: fakeUser(),
      profile: { id: 'u1', name: 'Old', avatarColor: '#fff' },
    });
    mockTables({ profiles: fail('db down') });

    await expect(useAuthStore.getState().updateProfile('New Name')).rejects.toThrow(
      'Could not update name. Please try again.'
    );
    expect(useAuthStore.getState().profile?.name).toBe('Old');
  });
});

describe('authStore — updateEmail', () => {
  it('sends the change request to Supabase auth', async () => {
    mockAuth.updateUser.mockResolvedValue({ error: null });

    await useAuthStore.getState().updateEmail('new@example.com');

    expect(mockAuth.updateUser).toHaveBeenCalledWith({ email: 'new@example.com' });
  });

  it('throws a plain-English error on failure', async () => {
    mockAuth.updateUser.mockResolvedValue({ error: new Error('nope') });

    await expect(useAuthStore.getState().updateEmail('new@example.com')).rejects.toThrow(
      'Could not update email. Please try again.'
    );
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// reloadMembership
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — reloadMembership', () => {
  it('is a no-op when signed out', async () => {
    await useAuthStore.getState().reloadMembership();
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('refreshes houseId, role and permissions from the database', async () => {
    useAuthStore.setState({ user: fakeUser() });
    mockTables({
      house_members: ok([{ house_id: 'h2', role: 'member', permissions: { bills: false } }]),
      houses: ok({ id: 'h2' }),
    });

    await useAuthStore.getState().reloadMembership();

    const s = useAuthStore.getState();
    expect(s.houseId).toBe('h2');
    expect(s.role).toBe('member');
    expect(s.permissions.bills).toBe(false);
    expect(s.permissions.grocery).toBe(true); // merged over defaults
  });

  it('clears the membership when the house no longer exists (ghost house)', async () => {
    useAuthStore.setState({ user: fakeUser(), houseId: 'h-old', role: 'admin' });
    mockTables({
      house_members: ok([{ house_id: 'h-ghost', role: 'admin', permissions: {} }]),
      houses: ok(null), // house row is gone
    });

    await useAuthStore.getState().reloadMembership();

    const s = useAuthStore.getState();
    expect(s.houseId).toBeNull();
    expect(s.role).toBeNull();
    expect(s.permissions).toEqual(DEFAULT_PERMISSIONS);
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// acceptUpdatedTerms
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — acceptUpdatedTerms', () => {
  it('is a no-op when signed out', async () => {
    await useAuthStore.getState().acceptUpdatedTerms();
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('records consent and clears the needs-acceptance flag', async () => {
    useAuthStore.setState({ user: fakeUser(), needsTermsAcceptance: true });
    mockTables({ user_consents: ok(null) });

    await useAuthStore.getState().acceptUpdatedTerms();

    const s = useAuthStore.getState();
    expect(s.needsTermsAcceptance).toBe(false);
    expect(s.isLoading).toBe(false);
  });

  it('keeps the flag and throws when the insert fails', async () => {
    useAuthStore.setState({ user: fakeUser(), needsTermsAcceptance: true });
    mockTables({ user_consents: fail('insert failed') });

    await expect(useAuthStore.getState().acceptUpdatedTerms()).rejects.toThrow(
      'Could not record acceptance. Please try again.'
    );
    expect(useAuthStore.getState().needsTermsAcceptance).toBe(true);
    expect(useAuthStore.getState().isLoading).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// Small state actions
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — small state actions', () => {
  it('setHouseId stores the id immediately', () => {
    useAuthStore.getState().setHouseId('h9');
    expect(useAuthStore.getState().houseId).toBe('h9');
  });

  it('clearPasswordRecovery resets the recovery flag', () => {
    useAuthStore.setState({ isPasswordRecovery: true });
    useAuthStore.getState().clearPasswordRecovery();
    expect(useAuthStore.getState().isPasswordRecovery).toBe(false);
  });

  it('clearError wipes the error message', () => {
    useAuthStore.setState({ error: 'boom' });
    useAuthStore.getState().clearError();
    expect(useAuthStore.getState().error).toBeNull();
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// Avatar / cover photos
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — avatar and cover', () => {
  const profile = { id: 'u1', name: 'Alice', avatarColor: '#fff', avatarUrl: 'old-url' };

  it('uploadAvatar stores the photo and swaps in a fresh signed URL', async () => {
    useAuthStore.setState({ user: fakeUser(), profile });
    mockTables({ profiles: ok(null) });
    mockStorageFrom.mockReturnValue({
      upload: jest.fn(async () => ({ error: null })),
      remove: jest.fn(async () => ({ error: null })),
      createSignedUrl: jest.fn(async () => ({
        data: { signedUrl: 'https://signed.example/avatar' },
        error: null,
      })),
    });

    // "aGVsbG8=" = base64 for "hello" — small enough to pass the 5 MB guard
    await useAuthStore.getState().uploadAvatar('file:///photo.jpg', 'image/jpeg', 'aGVsbG8=');

    expect(useAuthStore.getState().profile?.avatarUrl).toBe('https://signed.example/avatar');
  });

  it('uploadAvatar throws a plain-English error when the storage upload fails', async () => {
    useAuthStore.setState({ user: fakeUser(), profile });
    mockStorageFrom.mockReturnValue({
      upload: jest.fn(async () => ({ error: new Error('storage down') })),
      remove: jest.fn(async () => ({ error: null })),
      createSignedUrl: jest.fn(async () => ({ data: null, error: null })),
    });

    await expect(
      useAuthStore.getState().uploadAvatar('file:///photo.jpg', 'image/jpeg', 'aGVsbG8=')
    ).rejects.toThrow('Could not upload photo. Please try again.');
    expect(useAuthStore.getState().profile?.avatarUrl).toBe('old-url');
  });

  it('removeAvatar deletes the file and clears the URL from the profile', async () => {
    useAuthStore.setState({ user: fakeUser(), profile });
    mockTables({ profiles: ok(null) });

    await useAuthStore.getState().removeAvatar();

    expect(useAuthStore.getState().profile?.avatarUrl).toBeUndefined();
  });

  it('removeCover clears the cover URL from the profile', async () => {
    useAuthStore.setState({
      user: fakeUser(),
      profile: { ...profile, coverUrl: 'old-cover' },
    });
    mockTables({ profiles: ok(null) });

    await useAuthStore.getState().removeCover();

    expect(useAuthStore.getState().profile?.coverUrl).toBeUndefined();
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// initialize — app-startup session restore
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — initialize', () => {
  it('restores a signed-in session with profile and house membership', async () => {
    mockMemberOfHouse();
    mockAuth.onAuthStateChange.mockReturnValue({
      data: { subscription: { unsubscribe: jest.fn() } },
    });
    mockAuth.getSession.mockResolvedValue({
      data: { session: fakeSession() },
      error: null,
    });

    await useAuthStore.getState().initialize();

    const s = useAuthStore.getState();
    expect(s.user?.id).toBe('u1');
    expect(s.profile?.name).toBe('Alice');
    expect(s.houseId).toBe('h1');
    expect(s.role).toBe('admin');
    expect(s.isLoading).toBe(false);
    expect(mockRegisterPushToken).toHaveBeenCalledWith('u1', 'h1');
  });

  it('signs out and stops loading when the stored session is invalid', async () => {
    mockAuth.onAuthStateChange.mockReturnValue({
      data: { subscription: { unsubscribe: jest.fn() } },
    });
    mockAuth.getSession.mockResolvedValue({
      data: { session: null },
      error: new Error('invalid refresh token'),
    });
    mockAuth.signOut.mockResolvedValue({ error: null });

    await useAuthStore.getState().initialize();

    expect(mockAuth.signOut).toHaveBeenCalled();
    expect(useAuthStore.getState().isLoading).toBe(false);
    expect(useAuthStore.getState().user).toBeNull();
  });

  it('lands on the logged-out state when no session exists', async () => {
    mockAuth.onAuthStateChange.mockReturnValue({
      data: { subscription: { unsubscribe: jest.fn() } },
    });
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });

    await useAuthStore.getState().initialize();

    const s = useAuthStore.getState();
    expect(s.user).toBeNull();
    expect(s.isLoading).toBe(false);
  });

  it('flags password recovery when Supabase fires PASSWORD_RECOVERY', async () => {
    let authCallback: ((event: string, session: unknown) => Promise<void>) | undefined;
    mockAuth.onAuthStateChange.mockImplementation(
      (cb: (event: string, session: unknown) => Promise<void>) => {
        authCallback = cb;
        return { data: { subscription: { unsubscribe: jest.fn() } } };
      }
    );
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });

    await useAuthStore.getState().initialize();
    await authCallback?.('PASSWORD_RECOVERY', null);

    expect(useAuthStore.getState().isPasswordRecovery).toBe(true);
  });

  it('swaps in the refreshed session on TOKEN_REFRESHED without refetching data', async () => {
    let authCallback: ((event: string, session: unknown) => Promise<void>) | undefined;
    mockAuth.onAuthStateChange.mockImplementation(
      (cb: (event: string, session: unknown) => Promise<void>) => {
        authCallback = cb;
        return { data: { subscription: { unsubscribe: jest.fn() } } };
      }
    );
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });

    await useAuthStore.getState().initialize();
    mockFrom.mockClear();

    const refreshed = fakeSession();
    await authCallback?.('TOKEN_REFRESHED', refreshed);

    expect(useAuthStore.getState().session).toBe(refreshed);
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('clears local state when the auth listener reports a sign-out', async () => {
    let authCallback: ((event: string, session: unknown) => void) | undefined;
    mockAuth.onAuthStateChange.mockImplementation(
      (
        cb: (event: string, session: unknown) => void
      ): { data: { subscription: { unsubscribe: jest.Mock } } } => {
        authCallback = cb;
        return { data: { subscription: { unsubscribe: jest.fn() } } };
      }
    );
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });

    await useAuthStore.getState().initialize();
    useAuthStore.setState({ user: fakeUser(), houseId: 'h1' });

    authCallback?.('SIGNED_OUT', null);
    await flushDeferred();

    const s = useAuthStore.getState();
    expect(s.user).toBeNull();
    expect(s.houseId).toBeNull();
    expect(mockUnregisterPushToken).toHaveBeenCalledWith('u1', 'h1');
  });

  // ── Deadlock regression ─────────────────────────────────────────────────
  // Supabase serializes auth calls behind an internal lock and awaits the
  // onAuthStateChange callback *inside* it. If the callback does awaited
  // Supabase work synchronously, the operation that fired the event (e.g.
  // updateUser() during password reset) deadlocks and hangs forever. The
  // callback must return without touching the database; the heavy work is
  // deferred to a later tick. These tests lock that behaviour in.

  it('does not hit the database synchronously inside the auth callback (deadlock guard)', async () => {
    let authCallback: ((event: string, session: unknown) => void) | undefined;
    mockAuth.onAuthStateChange.mockImplementation(
      (cb: (event: string, session: unknown) => void) => {
        authCallback = cb;
        return { data: { subscription: { unsubscribe: jest.fn() } } };
      }
    );
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    mockMemberOfHouse();

    await useAuthStore.getState().initialize();
    mockFrom.mockClear();

    // The callback must return synchronously without querying Supabase...
    authCallback?.('USER_UPDATED', fakeSession());
    expect(mockFrom).not.toHaveBeenCalled();

    // ...and only then, on a later tick, populate the store.
    await flushDeferred();
    expect(mockFrom).toHaveBeenCalled();
    expect(useAuthStore.getState().user?.id).toBe('u1');
    expect(useAuthStore.getState().houseId).toBe('h1');
  });

  it('does not overwrite local sign-out state when a pending handler races a rejected signOut()', async () => {
    // Regression: latestAuthEventId was function-scoped to initialize(), so
    // signOut() could not advance it. A deferred handler queued before signOut()
    // would then pass the stale-event check and restore user/session into the store.
    let authCallback: ((event: string, session: unknown) => void) | undefined;
    mockAuth.onAuthStateChange.mockImplementation(
      (cb: (event: string, session: unknown) => void) => {
        authCallback = cb;
        return { data: { subscription: { unsubscribe: jest.fn() } } };
      }
    );
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    mockMemberOfHouse();
    // signOut() rejects (expired token) so onAuthStateChange never fires a SIGNED_OUT
    mockAuth.signOut.mockRejectedValue(new Error('token expired'));

    await useAuthStore.getState().initialize();

    // Fire an authenticated event — this queues a deferred handler but doesn't run it yet.
    authCallback?.('USER_UPDATED', fakeSession());

    // signOut() must increment latestAuthEventId before clearing local state,
    // so that the pending handler is invalidated even though the server call fails.
    await useAuthStore.getState().signOut();

    // Flush the deferred handler — it should bail because its eventId is now stale.
    await flushDeferred();

    // Local sign-out state must NOT be overwritten by the deferred authenticated handler.
    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().session).toBeNull();
  });

  it('lets a newer auth event win over a slower in-flight one (no stale overwrite)', async () => {
    let authCallback: ((event: string, session: unknown) => void) | undefined;
    mockAuth.onAuthStateChange.mockImplementation(
      (cb: (event: string, session: unknown) => void) => {
        authCallback = cb;
        return { data: { subscription: { unsubscribe: jest.fn() } } };
      }
    );
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    mockMemberOfHouse();

    await useAuthStore.getState().initialize();

    // Mirrors password reset: updateUser() (USER_UPDATED) immediately followed
    // by signOut() (SIGNED_OUT). The sign-out is the newer event and must win,
    // even though the sign-in handler's DB fetch resolves afterwards.
    authCallback?.('USER_UPDATED', fakeSession());
    authCallback?.('SIGNED_OUT', null);
    await flushDeferred();

    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().houseId).toBeNull();
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// uploadCover
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — uploadCover', () => {
  it('stores the cover photo and swaps in a fresh signed URL', async () => {
    useAuthStore.setState({
      user: fakeUser(),
      profile: { id: 'u1', name: 'Alice', avatarColor: '#fff' },
    });
    mockTables({ profiles: ok(null) });
    mockStorageFrom.mockReturnValue({
      upload: jest.fn(async () => ({ error: null })),
      remove: jest.fn(async () => ({ error: null })),
      createSignedUrl: jest.fn(async () => ({
        data: { signedUrl: 'https://signed.example/cover' },
        error: null,
      })),
    });

    await useAuthStore.getState().uploadCover('file:///cover.jpg', 'image/jpeg', 'aGVsbG8=');

    expect(useAuthStore.getState().profile?.coverUrl).toBe('https://signed.example/cover');
  });

  it('throws a plain-English error when the cover upload fails', async () => {
    useAuthStore.setState({
      user: fakeUser(),
      profile: { id: 'u1', name: 'Alice', avatarColor: '#fff' },
    });
    mockStorageFrom.mockReturnValue({
      upload: jest.fn(async () => ({ error: new Error('storage down') })),
      remove: jest.fn(async () => ({ error: null })),
      createSignedUrl: jest.fn(async () => ({ data: null, error: null })),
    });

    await expect(
      useAuthStore.getState().uploadCover('file:///cover.jpg', 'image/jpeg', 'aGVsbG8=')
    ).rejects.toThrow('Could not upload cover photo. Please try again.');
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// Faster app start: fewer round trips before the house data can load
// ────────────────────────────────────────────────────────────────────────────────

describe('authStore — faster start', () => {
  function startWithSession(): void {
    mockAuth.onAuthStateChange.mockReturnValue({
      data: { subscription: { unsubscribe: jest.fn() } },
    });
    mockAuth.getSession.mockResolvedValue({ data: { session: fakeSession() }, error: null });
  }

  it('checks the house exists in the membership request (no separate houses call)', async () => {
    startWithSession();
    mockTables({
      profiles: ok({ id: 'u1', name: 'Alice', avatar_color: '#6366f1' }),
      house_members: ok([{ house_id: 'h1', role: 'admin', permissions: {}, houses: { id: 'h1' } }]),
      user_consents: ok([{ id: 'c1' }]),
    });

    await useAuthStore.getState().initialize();

    expect(useAuthStore.getState().houseId).toBe('h1');
    expect(mockFrom.mock.calls.map((c) => c[0])).not.toContain('houses');
  });

  it('treats a membership whose embedded house is missing as a ghost house', async () => {
    useAuthStore.setState({ user: fakeUser(), houseId: 'h-old', role: 'admin' });
    mockTables({
      house_members: ok([{ house_id: 'h-ghost', role: 'admin', permissions: {}, houses: null }]),
    });

    await useAuthStore.getState().reloadMembership();

    expect(useAuthStore.getState().houseId).toBeNull();
    expect(mockFrom.mock.calls.map((c) => c[0])).not.toContain('houses');
  });

  it('opens with the profile first and fills in the photo a moment later', async () => {
    startWithSession();
    mockTables({
      profiles: ok({
        id: 'u1',
        name: 'Alice',
        avatar_color: '#6366f1',
        avatar_url: 'profiles:u1/avatar',
        cover_url: null,
      }),
      house_members: ok([{ house_id: 'h1', role: 'admin', permissions: {}, houses: { id: 'h1' } }]),
      user_consents: ok([{ id: 'c1' }]),
    });
    // Signing stays pending until we release it, so this test fails if app
    // start ever waits on the photo link again.
    let releaseSign: () => void = () => {};
    const signed = new Promise<{ data: { signedUrl: string }; error: null }>((resolve) => {
      releaseSign = (): void =>
        resolve({ data: { signedUrl: 'https://signed/avatar' }, error: null });
    });
    const createSignedUrl = jest.fn(() => signed);
    mockStorageFrom.mockImplementation(() => ({
      createSignedUrl,
      upload: jest.fn(async () => ({ error: null })),
      remove: jest.fn(async () => ({ error: null })),
    }));

    await useAuthStore.getState().initialize();
    // Profile and house are in while the photo link is still being made.
    expect(useAuthStore.getState().profile?.name).toBe('Alice');
    expect(useAuthStore.getState().houseId).toBe('h1');
    expect(useAuthStore.getState().isLoading).toBe(false);
    expect(useAuthStore.getState().profile?.avatarUrl).toBeUndefined();

    releaseSign();
    await flushDeferred();
    expect(createSignedUrl).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().profile?.avatarUrl).toBe('https://signed/avatar');
  });

  it('does not bring back a photo removed while its link was being made', async () => {
    startWithSession();
    mockTables({
      profiles: ok({
        id: 'u9',
        name: 'Alice',
        avatar_color: '#6366f1',
        avatar_url: 'profiles:u9/avatar',
        cover_url: null,
      }),
      house_members: ok([{ house_id: 'h1', role: 'admin', permissions: {}, houses: { id: 'h1' } }]),
      user_consents: ok([{ id: 'c1' }]),
    });
    mockAuth.getSession.mockResolvedValue({ data: { session: fakeSession('u9') }, error: null });
    let releaseSign: () => void = () => {};
    const signed = new Promise<{ data: { signedUrl: string }; error: null }>((resolve) => {
      releaseSign = (): void => resolve({ data: { signedUrl: 'https://signed/old' }, error: null });
    });
    mockStorageFrom.mockImplementation(() => ({
      createSignedUrl: jest.fn(() => signed),
      upload: jest.fn(async () => ({ error: null })),
      remove: jest.fn(async () => ({ error: null })),
    }));

    await useAuthStore.getState().initialize();
    await useAuthStore.getState().removeAvatar();
    releaseSign();
    await flushDeferred();

    expect(useAuthStore.getState().profile?.avatarUrl).toBeUndefined();
  });

  it('keeps the photo when a second profile load lands after the first filled it in', async () => {
    startWithSession();
    mockTables({
      profiles: ok({
        id: 'u1',
        name: 'Alice',
        avatar_color: '#6366f1',
        avatar_url: 'profiles:u1/avatar',
        cover_url: null,
      }),
      house_members: ok([{ house_id: 'h1', role: 'admin', permissions: {}, houses: { id: 'h1' } }]),
      user_consents: ok([{ id: 'c1' }]),
    });
    mockStorageFrom.mockImplementation(() => ({
      createSignedUrl: jest.fn(async () => ({
        data: { signedUrl: 'https://signed/avatar' },
        error: null,
      })),
      upload: jest.fn(async () => ({ error: null })),
      remove: jest.fn(async () => ({ error: null })),
    }));

    await useAuthStore.getState().initialize();
    await flushDeferred();
    expect(useAuthStore.getState().profile?.avatarUrl).toBe('https://signed/avatar');

    // A sign-in for the same user stores its own copy of the profile afterwards.
    mockAuth.signInWithPassword.mockResolvedValue({
      data: { user: fakeUser(), session: fakeSession() },
      error: null,
    });
    await useAuthStore.getState().signIn('alice@example.com', 'pw');
    expect(useAuthStore.getState().profile?.avatarUrl).toBe('https://signed/avatar');
    await flushDeferred();
    expect(useAuthStore.getState().profile?.avatarUrl).toBe('https://signed/avatar');
  });
});
