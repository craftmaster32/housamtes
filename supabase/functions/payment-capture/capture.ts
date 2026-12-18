// Logic for the payment-capture Edge Function, kept apart from the Deno.serve
// wrapper so Jest can test it with a fake Supabase client.
//
// Called by an iPhone Shortcuts automation ("When I tap a Wallet card") or an
// Android helper app right after an Apple Pay / Google Pay payment. Saves the
// payment as a private "pending" row and pings only that user so they can add
// it to house bills with one tap.

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { fetchPushDevices, sendPush, type PushMessage } from '../_shared/push.ts';

// deno-lint-ignore no-explicit-any
type Supabase = SupabaseClient<any, any, any>;

export type Lang = 'en' | 'es' | 'he';
export type PaymentSource = 'apple_pay' | 'google_pay' | 'other';

export const MAX_AMOUNT = 100000;
export const MAX_MERCHANT_LENGTH = 120;
export const MAX_CARD_LENGTH = 80;
/** Same payment twice within this window = one payment (the trigger can fire twice). */
export const DUPLICATE_WINDOW_MS = 2 * 60 * 1000;
/** Safety cap so a leaked key can't flood someone with notifications. */
export const MAX_PER_DAY = 50;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CaptureResult {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Turns whatever the phone sends ("₪42.50", "42,50 ₪", "1,234.56", 42.5) into a
 * number with 2 decimals, or null when it isn't a usable positive amount.
 */
export function parseAmount(raw: unknown): number | null {
  let value: number;
  if (typeof raw === 'number') {
    value = raw;
  } else if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text || text.length > 200) return null;
    // Take the first number in the text, so a whole notification line like
    // "₪42.50 with Visa ••1234" works too.
    const match = /\d[\d.,\s\u00a0\u202f]*/.exec(text);
    if (!match) return null;
    // A minus sign or bracket right before the number means a refund — not
    // something to split.
    if (/[-\u2212(]\s*\D{0,3}\s*$/.test(text.slice(0, match.index))) return null;
    let s = match[0].replace(/[\s\u00a0\u202f]/g, '').replace(/[.,]+$/, '');
    const lastDot = s.lastIndexOf('.');
    const lastComma = s.lastIndexOf(',');
    if (lastDot >= 0 && lastComma >= 0) {
      // Both used: the one that comes last is the decimal point.
      if (lastComma > lastDot) s = s.replace(/\./g, '').replace(',', '.');
      else s = s.replace(/,/g, '');
    } else if (lastComma >= 0) {
      const commas = s.split(',').length - 1;
      const decimals = s.length - lastComma - 1;
      // "42,50" → 42.50 ; "1,234" or "1,234,567" → thousands
      s = commas === 1 && decimals > 0 && decimals <= 2 ? s.replace(',', '.') : s.replace(/,/g, '');
    } else if (lastDot >= 0) {
      const dots = s.split('.').length - 1;
      // "1.234.567" → thousands ; a single dot is a decimal point
      if (dots > 1) s = s.replace(/\./g, '');
    }
    value = Number(s);
  } else {
    return null;
  }
  if (!Number.isFinite(value) || value <= 0 || value > MAX_AMOUNT) return null;
  const rounded = Math.round(value * 100) / 100;
  return rounded > 0 ? rounded : null;
}

/** Cleans free text from the phone: no control characters, single spaces, capped length. */
export function cleanText(raw: unknown, maxLength: number): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const text = String(raw)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return Array.from(text).slice(0, maxLength).join('').trim();
}

export function parseSource(raw: unknown): PaymentSource {
  const s = typeof raw === 'string' ? raw.toLowerCase().replace(/[\s-]/g, '_') : '';
  if (s === 'google_pay' || s === 'googlepay' || s === 'google_wallet' || s === 'android') {
    return 'google_pay';
  }
  if (s === 'other') return 'other';
  return 'apple_pay';
}

export function normalizeLang(value: string | null | undefined): Lang {
  const short = (value ?? 'en').slice(0, 2).toLowerCase();
  return short === 'es' || short === 'he' ? short : 'en';
}

function formatAmount(amount: number): string {
  return Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
}

/** Notification text, in the language that device uses. */
export function paymentCapturedCopy(
  lang: Lang,
  p: { amount: number; currency: string; merchant: string }
): { title: string; body: string } {
  const money = `${p.currency}${formatAmount(p.amount)}`;
  if (lang === 'he') {
    return {
      title: '💳 שילמת עכשיו',
      body: `${money} ב-${p.merchant}. להוסיף לחשבונות הבית? לחצו כדי להוסיף.`,
    };
  }
  if (lang === 'es') {
    return {
      title: '💳 Acabas de pagar',
      body: `${money} en ${p.merchant}. ¿Lo añades a las cuentas de la casa? Toca para añadirlo.`,
    };
  }
  return {
    title: '💳 You just paid',
    body: `${money} at ${p.merchant}. Add it to house bills? Tap to add it.`,
  };
}

export function readBearerToken(header: string | null): string | null {
  const token = (header ?? '').replace(/^Bearer\s+/i, '').trim();
  return token ? token : null;
}

/**
 * Saves one captured payment and pings its owner.
 * `body` is the parsed JSON the phone sent: { amount, merchant, card?, source? }.
 */
export async function capturePayment(
  supabase: Supabase,
  token: string | null,
  body: unknown,
  now: Date = new Date()
): Promise<CaptureResult> {
  if (!token) return { status: 401, body: { error: 'Missing key' } };
  if (!UUID_RE.test(token)) return { status: 401, body: { error: 'Invalid key' } };

  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const amount = parseAmount(input.amount);
  if (amount === null) {
    return { status: 400, body: { error: 'Amount must be a positive number' } };
  }
  const merchant = cleanText(input.merchant, MAX_MERCHANT_LENGTH) ?? 'Payment';
  const card = cleanText(input.card, MAX_CARD_LENGTH);
  const source = parseSource(input.source);

  const { data: profile, error: profileErr } = await supabase
    .from('profiles')
    .select('id')
    .eq('payment_capture_token', token)
    .maybeSingle();
  if (profileErr) return { status: 500, body: { error: 'Could not check key' } };
  if (!profile) return { status: 401, body: { error: 'Invalid key' } };
  const userId = (profile as { id: string }).id;

  const { data: memberRows, error: memberErr } = await supabase
    .from('house_members')
    .select('house_id')
    .eq('user_id', userId)
    .limit(1);
  if (memberErr) return { status: 500, body: { error: 'Could not find your house' } };
  const houseId = ((memberRows ?? []) as Array<{ house_id: string }>)[0]?.house_id;
  if (!houseId) return { status: 409, body: { error: 'You are not in a house yet' } };

  // Recent captures: used for the duplicate check and the daily cap.
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const { data: recentRows, error: recentErr } = await supabase
    .from('pending_payments')
    .select('id, amount, merchant, created_at')
    .eq('user_id', userId)
    .gte('created_at', dayAgo);
  if (recentErr) return { status: 500, body: { error: 'Could not save payment' } };
  const recent = (recentRows ?? []) as Array<{
    id: string;
    amount: number | string;
    merchant: string;
    created_at: string;
  }>;

  const dupeSince = now.getTime() - DUPLICATE_WINDOW_MS;
  const duplicate = recent.find(
    (r) =>
      Number(r.amount) === amount &&
      r.merchant === merchant &&
      new Date(r.created_at).getTime() >= dupeSince
  );
  if (duplicate) return { status: 200, body: { ok: true, id: duplicate.id, duplicate: true } };
  if (recent.length >= MAX_PER_DAY) {
    return { status: 429, body: { error: 'Too many payments today' } };
  }

  const { data: inserted, error: insertErr } = await supabase
    .from('pending_payments')
    .insert({
      house_id: houseId,
      user_id: userId,
      amount,
      merchant,
      card,
      source,
      paid_at: now.toISOString(),
    })
    .select('id')
    .single();
  if (insertErr || !inserted) return { status: 500, body: { error: 'Could not save payment' } };
  const id = (inserted as { id: string }).id;

  // Ping only the person who paid. A failed ping doesn't lose the payment —
  // it still waits on the Bills screen.
  try {
    const { data: houseRow } = await supabase
      .from('houses')
      .select('currency')
      .eq('id', houseId)
      .maybeSingle();
    const currency = (houseRow as { currency?: string | null } | null)?.currency ?? '₪';
    const devices = await fetchPushDevices(supabase, { userIds: [userId], houseIds: [houseId] });
    const messages: PushMessage[] = devices.map((d) => {
      const copy = paymentCapturedCopy(normalizeLang(d.language), { amount, currency, merchant });
      return {
        to: d.token,
        title: copy.title,
        body: copy.body,
        data: { screen: 'bills', open: 'pending_payments', pendingPaymentId: id },
        sound: 'default',
        priority: 'high',
        web: d.web,
      };
    });
    if (messages.length > 0) await sendPush(supabase, messages);
  } catch (err) {
    console.warn('[payment-capture] push failed', err);
  }

  return { status: 200, body: { ok: true, id } };
}
