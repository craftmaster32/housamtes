import { Platform } from 'react-native';
import { supabase } from '@lib/supabase';
import { captureError } from '@lib/errorTracking';
import i18n from '@lib/i18n';

/** This browser's language for push copy — one of the supported app languages. */
function currentLanguage(): 'en' | 'es' | 'he' {
  const short = (i18n.language ?? 'en').slice(0, 2);
  return short === 'es' || short === 'he' ? short : 'en';
}

export type WebPushStatus = 'granted' | 'denied' | 'default' | 'unavailable';

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  return Uint8Array.from([...rawData].map((char) => char.charCodeAt(0)));
}

function isWebPushSupported(): boolean {
  return (
    Platform.OS === 'web' &&
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    typeof Notification !== 'undefined'
  );
}

async function subscribeAndSave(userId: string, houseId: string): Promise<boolean> {
  const vapidPublicKey = process.env.EXPO_PUBLIC_VAPID_PUBLIC_KEY;
  if (!vapidPublicKey) return false;

  try {
    const registration = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;

    let existingSub = await registration.pushManager.getSubscription();

    // Safari (and occasionally Chrome) can silently invalidate a subscription — the push
    // service starts returning 410, send-push deletes the row, but PushManager keeps
    // handing us back the same stale subscription object. If the DB row for this
    // (user, house) is missing or points at a different endpoint, treat the local
    // subscription as dead: unsubscribe and create a fresh one so a new endpoint gets saved.
    if (existingSub) {
      const { data: row, error: readError } = await supabase
        .from('web_push_subscriptions')
        .select('endpoint')
        .eq('user_id', userId)
        .eq('house_id', houseId)
        .maybeSingle();
      // Only reconcile when the read actually succeeded — on a network / auth blip,
      // reuse the local sub rather than churning it based on a phantom "missing row".
      if (!readError && (!row || row.endpoint !== existingSub.endpoint)) {
        await existingSub.unsubscribe();
        existingSub = null;
      }
    }

    const subscription =
      existingSub ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidPublicKey) as unknown as BufferSource,
      }));

    const json = subscription.toJSON();
    const p256dh = json.keys?.p256dh;
    const auth = json.keys?.auth;
    if (!p256dh || !auth) return false;

    const { error: upsertError } = await supabase.from('web_push_subscriptions').upsert(
      {
        user_id: userId,
        house_id: houseId,
        endpoint: subscription.endpoint,
        p256dh,
        auth,
        language: currentLanguage(),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id,house_id' }
    );
    if (upsertError) throw upsertError;
    return true;
  } catch (err) {
    captureError(err, { context: 'subscribeAndSave', userId, houseId });
    throw err;
  }
}

// Startup calls registerWebPush from more than one place (sign-in and the data
// load). Share one in-flight run per user+house so it only hits the server once.
const _registerInFlight = new Map<string, Promise<void>>();

/** Called on startup — re-subscribes silently if already granted. Never asks for permission. */
export function registerWebPush(userId: string, houseId: string): Promise<void> {
  if (!isWebPushSupported()) return Promise.resolve();
  if (Notification.permission !== 'granted') return Promise.resolve();
  const key = `${userId}:${houseId}`;
  const inFlight = _registerInFlight.get(key);
  if (inFlight) return inFlight;
  const run = (async (): Promise<void> => {
    try {
      await subscribeAndSave(userId, houseId);
    } catch (err) {
      captureError(err, { context: 'registerWebPush' });
    } finally {
      _registerInFlight.delete(key);
    }
  })();
  _registerInFlight.set(key, run);
  return run;
}

/** Called from a user tap — asks for permission then subscribes. Must be triggered by a gesture. */
export async function enableWebPush(userId: string, houseId: string): Promise<WebPushStatus> {
  if (!isWebPushSupported()) return 'unavailable';
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return permission as WebPushStatus;
    await subscribeAndSave(userId, houseId);
    return 'granted';
  } catch (err) {
    captureError(err, { context: 'enableWebPush' });
    return 'unavailable';
  }
}

export interface RefreshWebPushResult {
  ok: boolean;
  reason:
    | 'saved'
    | 'unsupported'
    | 'blocked'
    | 'default'
    | 'vapid-missing'
    | 'no-keys'
    | 'db-error'
    | 'exception';
  message?: string;
}

/**
 * Force a fresh subscription, bypassing the "reuse existing sub" path.
 * Called from a user tap when the "On" state is stuck and the DB row is missing.
 * Must be triggered by a gesture on Safari.
 */
export async function refreshWebPush(
  userId: string,
  houseId: string
): Promise<RefreshWebPushResult> {
  if (!isWebPushSupported()) {
    return { ok: false, reason: 'unsupported', message: 'Web push not supported here' };
  }
  try {
    if (Notification.permission !== 'granted') {
      const permission = await Notification.requestPermission();
      if (permission === 'denied') return { ok: false, reason: 'blocked' };
      if (permission !== 'granted') return { ok: false, reason: 'default' };
    }

    const vapidPublicKey = process.env.EXPO_PUBLIC_VAPID_PUBLIC_KEY;
    if (!vapidPublicKey) {
      return {
        ok: false,
        reason: 'vapid-missing',
        message: 'EXPO_PUBLIC_VAPID_PUBLIC_KEY not set in build',
      };
    }

    const registration = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;

    // Always drop the local sub first so PushManager mints a fresh endpoint.
    const existing = await registration.pushManager.getSubscription();
    if (existing) await existing.unsubscribe();

    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey) as unknown as BufferSource,
    });

    const json = subscription.toJSON();
    const p256dh = json.keys?.p256dh;
    const auth = json.keys?.auth;
    if (!p256dh || !auth) return { ok: false, reason: 'no-keys' };

    const { error: dbError } = await supabase.from('web_push_subscriptions').upsert(
      {
        user_id: userId,
        house_id: houseId,
        endpoint: subscription.endpoint,
        p256dh,
        auth,
        language: currentLanguage(),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id,house_id' }
    );
    if (dbError) return { ok: false, reason: 'db-error', message: dbError.message };

    return { ok: true, reason: 'saved' };
  } catch (err) {
    captureError(err, { context: 'refreshWebPush' });
    return {
      ok: false,
      reason: 'exception',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export function getWebPushStatus(): WebPushStatus {
  if (!isWebPushSupported()) return 'unavailable';
  return Notification.permission as WebPushStatus;
}

/**
 * Reconcile the browser subscription with the saved server row and report
 * whether push is genuinely deliverable — not just whether a subscription
 * object lingers in the browser.
 *
 * A stale Safari subscription is the classic silent failure: the browser still
 * hands back a PushSubscription (so the toggle looks "On"), but the matching
 * server row was deleted after the push service returned 410, so nothing is
 * ever sent. This runs the same repair path as startup (re-subscribe + re-save
 * a fresh endpoint) and then confirms a live subscription exists, so the
 * settings toggle reflects real delivery. Permission must already be granted;
 * it never prompts. Returns null when the state can't be determined (e.g. a
 * transient network/auth blip), so callers can leave the prior state untouched.
 */
export async function syncWebPushSubscription(
  userId: string,
  houseId: string
): Promise<boolean | null> {
  if (!isWebPushSupported()) return false;
  if (Notification.permission !== 'granted') return false;
  try {
    // Reconciles a stale/missing server row and saves the current endpoint.
    // Returns false when persistence was skipped (e.g. missing VAPID key) — in
    // that case we cannot confirm deliverability, so propagate null to the caller.
    const persisted = await subscribeAndSave(userId, houseId);
    if (!persisted) return null;
    const registration = await navigator.serviceWorker.getRegistration('/sw.js');
    const sub = await registration?.pushManager.getSubscription();
    return !!sub;
  } catch (err) {
    captureError(err, { context: 'syncWebPushSubscription', userId, houseId });
    return null;
  }
}

/**
 * Whether this browser currently has a live push subscription — i.e. push is
 * really ON, not just permission-granted. After unregisterWebPush the browser
 * permission stays 'granted' but the subscription is gone, so the settings
 * toggle must read the subscription, not the permission, to show on/off.
 */
export async function hasActiveWebPushSubscription(
  userId?: string,
  houseId?: string
): Promise<boolean | null> {
  if (!isWebPushSupported()) return false;
  if (Notification.permission !== 'granted') return false;
  try {
    const registration = await navigator.serviceWorker.getRegistration('/sw.js');
    const sub = await registration?.pushManager.getSubscription();
    return !!sub;
  } catch (err) {
    captureError(err, {
      context: 'hasActiveWebPushSubscription',
      ...(userId !== undefined && { userId }),
      ...(houseId !== undefined && { houseId }),
    });
    return null;
  }
}

/**
 * Returns true only when both server row deletion and browser unsubscription
 * succeed. Server and browser operations are separated so a server failure
 * does not prevent the local subscription being cancelled.
 */
export async function unregisterWebPush(userId: string, houseId: string): Promise<boolean> {
  if (Platform.OS !== 'web') return true;
  if (typeof window === 'undefined') return true;

  let serverSuccess = true;
  try {
    const { error: deleteError } = await supabase
      .from('web_push_subscriptions')
      .delete()
      .eq('user_id', userId)
      .eq('house_id', houseId);
    if (deleteError) throw deleteError;
  } catch (err) {
    captureError(err, { context: 'unregisterWebPush:server', userId, houseId });
    serverSuccess = false;
  }

  let browserSuccess = true;
  try {
    if ('serviceWorker' in navigator) {
      const registration = await navigator.serviceWorker.getRegistration('/sw.js');
      const sub = await registration?.pushManager.getSubscription();
      if (sub) {
        const unsubResult = await sub.unsubscribe();
        if (!unsubResult) browserSuccess = false;
      }
    }
  } catch (err) {
    captureError(err, { context: 'unregisterWebPush:browser', userId, houseId });
    browserSuccess = false;
  }

  return serverSuccess && browserSuccess;
}

/** A notification tap the service worker passed to the already-open app. */
export interface NotificationOpen {
  screen: string;
  open: string;
}

/**
 * Listens for notification taps while the web app is already open (the
 * service worker only focuses the window, so it tells us where to go).
 * Returns a cleanup function. Does nothing outside the web app.
 */
export function listenForNotificationOpens(onOpen: (tap: NotificationOpen) => void): () => void {
  if (
    Platform.OS !== 'web' ||
    typeof navigator === 'undefined' ||
    !('serviceWorker' in navigator)
  ) {
    return (): void => {};
  }
  const handler = (event: MessageEvent): void => {
    const msg = event.data as { type?: unknown; screen?: unknown; open?: unknown } | null;
    if (!msg || msg.type !== 'housemates:open') return;
    if (typeof msg.screen !== 'string' || typeof msg.open !== 'string') return;
    // Only plain in-app paths like "bills" — never a full address.
    if (!/^[a-z0-9/_-]{1,40}$/i.test(msg.screen)) return;
    onOpen({ screen: msg.screen, open: msg.open });
  };
  navigator.serviceWorker.addEventListener('message', handler);
  return (): void => navigator.serviceWorker.removeEventListener('message', handler);
}
