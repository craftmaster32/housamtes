// Logic for the payment-capture Edge Function, kept apart from the Deno.serve
// wrapper so Jest can test it with a fake Supabase client.
//
// Called by an iPhone Shortcuts automation ("When I tap a Wallet card") or an
// Android helper app right after an Apple Pay / Google Pay payment.
//
// The phone can send what the person picked in a quick menu (`choice`):
// - "shared": made into a house bill right away, split between everyone in the
//   house that day; housemates get the usual "new expense" ping.
// - "personal" ("just me"): kept private, counted only in their own spending.
// - "ignore": nothing is saved.
// - no choice: saved as a private "pending" row and only that person is pinged,
//   so they can decide on the Bills screen.
// - "page": saved as "pending" with no ping; the Shortcut then opens the
//   Housemates quick page (/bills/pay/<id>) where they decide.

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { fetchPushDevices, sendPush, type PushMessage } from '../_shared/push.ts';
import { instantPushCopy } from '../_shared/notificationCopy.ts';
import {
  dayIn,
  guessCategory,
  membersOn,
  parseChoice,
  toMemberSpans,
  type PaymentChoice,
} from './shared.ts';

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
      body: `${money} ב-${p.merchant}. משותף, רק אני או להתעלם? לחצו כדי לבחור.`,
    };
  }
  if (lang === 'es') {
    return {
      title: '💳 Acabas de pagar',
      body: `${money} en ${p.merchant}. ¿Compartido, solo yo o ignorar? Toca para elegir.`,
    };
  }
  return {
    title: '💳 You just paid',
    body: `${money} at ${p.merchant}. Shared, just me or ignore? Tap to choose.`,
  };
}

/** What the Shortcut can show after it runs (its "Show Notification" step). */
export type ChoiceOutcome = 'shared' | 'personal' | 'pending' | 'ignored' | 'duplicate' | 'settled';

export function choiceMessage(
  lang: Lang,
  outcome: ChoiceOutcome,
  p: { amount: number; currency: string; merchant: string; people?: number }
): string {
  const money = `${p.currency}${formatAmount(p.amount)}`;
  const people = p.people ?? 1;
  if (lang === 'he') {
    switch (outcome) {
      case 'shared':
        return `${money} ב-${p.merchant} נוסף לחשבונות הבית, מתחלק בין ${people}.`;
      case 'personal':
        return `${money} ב-${p.merchant} נשמר בהוצאות האישיות שלך.`;
      case 'ignored':
        return 'לא נשמר.';
      case 'duplicate':
        return 'התשלום הזה כבר נשמר.';
      case 'settled':
        return 'התאריך הזה כבר סוגר חשבון. פתחו את Housemates כדי להוסיף אותו.';
      default:
        return 'נשמר. פתחו את Housemates כדי להחליט.';
    }
  }
  if (lang === 'es') {
    switch (outcome) {
      case 'shared':
        return `${money} en ${p.merchant} añadido a las cuentas de la casa, dividido entre ${people}.`;
      case 'personal':
        return `${money} en ${p.merchant} guardado en tus gastos personales.`;
      case 'ignored':
        return 'No se guardó.';
      case 'duplicate':
        return 'Este pago ya estaba guardado.';
      case 'settled':
        return 'Esa fecha ya está saldada. Abre Housemates para añadirlo.';
      default:
        return 'Guardado. Abre Housemates para decidir.';
    }
  }
  switch (outcome) {
    case 'shared':
      return `Added ${money} at ${p.merchant} to house bills, split between ${people}.`;
    case 'personal':
      return `Saved ${money} at ${p.merchant} to your own spending.`;
    case 'ignored':
      return 'Not saved.';
    case 'duplicate':
      return 'This payment was already saved.';
    case 'settled':
      return 'That day is already settled up. Open Housemates to add it.';
    default:
      return 'Saved. Open Housemates to decide.';
  }
}

export function readBearerToken(header: string | null): string | null {
  const token = (header ?? '').replace(/^Bearer\s+/i, '').trim();
  return token ? token : null;
}

/**
 * Saves one captured payment and does what the person chose on the phone.
 * `body` is the parsed JSON the phone sent: { amount, merchant, card?, source?, choice? }.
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
  // An unknown word counts as no choice: the payment waits and the person is pinged.
  const choice: PaymentChoice | null = parseChoice(input.choice);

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

  const { data: houseRow, error: houseErr } = await supabase
    .from('houses')
    .select('currency, timezone')
    .eq('id', houseId)
    .maybeSingle();
  // Without the house's time zone the bill's date could be a day off, so a
  // "Shared" payment then waits for the app instead (see below).
  const houseKnown = !houseErr && !!houseRow;
  const house = (houseRow ?? {}) as { currency?: string | null; timezone?: string | null };
  const currency = house.currency ?? '₪';

  // The payer's phones: their language for the reply, and where a ping goes.
  let payerDevices: Awaited<ReturnType<typeof fetchPushDevices>> = [];
  try {
    payerDevices = await fetchPushDevices(supabase, { userIds: [userId], houseIds: [houseId] });
  } catch (err) {
    console.warn('[payment-capture] device lookup failed', err);
  }
  const lang = normalizeLang(payerDevices[0]?.language);
  const reply = (
    outcome: ChoiceOutcome,
    extra: Record<string, unknown> = {},
    people?: number
  ): CaptureResult => ({
    status: 200,
    body: {
      ok: true,
      outcome,
      message: choiceMessage(lang, outcome, { amount, currency, merchant, people }),
      ...extra,
    },
  });

  if (choice === 'ignore') return reply('ignored');

  // "Shared": work out the bill now. If that can't be done safely, the payment
  // waits on the Bills screen instead (and the person is pinged), so nothing is lost.
  let status: 'pending' | 'personal' | 'added' = choice === 'personal' ? 'personal' : 'pending';
  let bill: SharedBill | null = null;
  let settled = false;
  if (choice === 'shared' && houseKnown) {
    const plan = await planSharedBill(supabase, {
      userId,
      houseId,
      merchant,
      now,
      timeZone: house.timezone ?? null,
    });
    if (plan.kind === 'bill') {
      status = 'added';
      bill = plan.bill;
    } else if (plan.kind === 'settled') {
      settled = true;
    }
  }

  // Duplicate check, daily cap and insert (and the bill, for "shared") run as
  // one locked step in the database, so two identical requests make one row.
  const { data: rpcRows, error: rpcErr } = await supabase.rpc('capture_pending_payment', {
    p_user_id: userId,
    p_house_id: houseId,
    p_amount: amount,
    p_merchant: merchant,
    p_card: card,
    p_source: source,
    p_paid_at: now.toISOString(),
    p_window_seconds: DUPLICATE_WINDOW_MS / 1000,
    p_max_per_day: MAX_PER_DAY,
    p_status: status,
    p_bill: bill,
  });
  if (rpcErr) return { status: 500, body: { error: 'Could not save payment' } };
  const saved = (
    (rpcRows ?? []) as Array<{
      payment_id: string | null;
      outcome: string;
      bill_id?: string | null;
    }>
  )[0];
  if (!saved) return { status: 500, body: { error: 'Could not save payment' } };
  if (saved.outcome === 'limited') {
    return { status: 429, body: { error: 'Too many payments today' } };
  }
  if (saved.outcome === 'duplicate') {
    return reply('duplicate', { id: saved.payment_id, duplicate: true });
  }
  if (saved.outcome === 'not_member') {
    return { status: 409, body: { error: 'You are not in a house yet' } };
  }
  // Settled up meanwhile: the database kept it waiting instead of making the bill.
  if (saved.outcome === 'settled' && saved.payment_id) {
    status = 'pending';
    bill = null;
    settled = true;
  } else if (saved.outcome !== 'created' || !saved.payment_id) {
    return { status: 500, body: { error: 'Could not save payment' } };
  }
  const id = saved.payment_id;

  if (status === 'added' && bill) {
    await notifyHousematesOfBill(supabase, { houseId, userId, amount, currency, merchant });
    return reply('shared', { id, billId: saved.bill_id ?? null }, bill.split_between.length);
  }
  if (status === 'personal') return reply('personal', { id });

  // "page" (the quick page is opening next) still pings: if the page can't
  // show it (signed out, offline), the ping is what keeps it from being missed.
  // Ping only the person who paid. A failed ping doesn't lose the payment —
  // it still waits on the Bills screen.
  try {
    const messages: PushMessage[] = payerDevices.map((d) => {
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

  return reply(settled ? 'settled' : 'pending', { id });
}

/** The bill fields sent to the database for a "shared" payment. */
export interface SharedBill {
  title: string;
  split_between: string[];
  category: string;
  date: string;
}

type SharedPlan = { kind: 'bill'; bill: SharedBill } | { kind: 'settled' } | { kind: 'failed' };

/**
 * The house bill for a "shared" payment: dated today in the house's time zone,
 * split equally between everyone who lived in the house that day (including
 * someone who moved out today), category guessed from the shop name. A day the
 * house already settled up is left for the app, which warns before changing it.
 */
export async function planSharedBill(
  supabase: Supabase,
  p: { userId: string; houseId: string; merchant: string; now: Date; timeZone: string | null }
): Promise<SharedPlan> {
  try {
    const date = dayIn(p.now, p.timeZone);
    const [membersRes, formerRes, settledRes, categoriesRes] = await Promise.all([
      supabase.from('house_members').select('user_id, joined_at').eq('house_id', p.houseId),
      supabase.from('former_members').select('user_id, left_at').eq('house_id', p.houseId),
      supabase
        .from('settlement_payments')
        .select('covers_until')
        .eq('house_id', p.houseId)
        .not('covers_until', 'is', null)
        .order('covers_until', { ascending: false })
        .limit(1),
      supabase.from('expense_categories').select('name').eq('house_id', p.houseId),
    ]);
    if (membersRes.error || formerRes.error || settledRes.error || categoriesRes.error) {
      return { kind: 'failed' };
    }
    const settledUntil = ((settledRes.data ?? []) as Array<{ covers_until: string | null }>)[0]
      ?.covers_until;
    if (settledUntil && date <= settledUntil) return { kind: 'settled' };

    const current = (
      (membersRes.data ?? []) as Array<{ user_id: string; joined_at: string | null }>
    ).map((m) => ({ id: m.user_id, joinedAt: m.joined_at ?? null }));
    const former = (
      (formerRes.data ?? []) as Array<{ user_id: string; left_at: string | null }>
    ).map((f) => ({ id: f.user_id, leftAt: f.left_at ?? null }));
    const then = membersOn(toMemberSpans(current, former), date, p.timeZone);
    // The payer is always in their own payment's split.
    const split = then.includes(p.userId) ? then : [...then, p.userId];

    const names = ((categoriesRes.data ?? []) as Array<{ name: string }>).map((c) => c.name);
    return {
      kind: 'bill',
      bill: {
        title: p.merchant,
        split_between: split,
        category: guessCategory(p.merchant, names),
        date,
      },
    };
  } catch (err) {
    console.warn('[payment-capture] could not plan shared bill', err);
    return { kind: 'failed' };
  }
}

/**
 * The usual "new expense" ping to everyone else in the house who has those on.
 * A failed ping never undoes the bill.
 */
async function notifyHousematesOfBill(
  supabase: Supabase,
  p: { houseId: string; userId: string; amount: number; currency: string; merchant: string }
): Promise<void> {
  try {
    const { data: members } = await supabase
      .from('house_members')
      .select('user_id')
      .eq('house_id', p.houseId);
    const others = ((members ?? []) as Array<{ user_id: string }>)
      .map((m) => m.user_id)
      .filter((id) => id !== p.userId);
    if (others.length === 0) return;

    const { data: prefs, error: prefsErr } = await supabase
      .from('notification_preferences')
      .select('user_id, notify_bill_added')
      .eq('house_id', p.houseId)
      .in('user_id', others);
    // Can't tell who turned these pings off: send none rather than ping them anyway.
    if (prefsErr) {
      console.warn('[payment-capture] could not read ping settings', prefsErr);
      return;
    }
    const optedOut = new Set(
      ((prefs ?? []) as Array<{ user_id: string; notify_bill_added: boolean | null }>)
        .filter((r) => r.notify_bill_added === false)
        .map((r) => r.user_id)
    );
    const targets = others.filter((id) => !optedOut.has(id));
    if (targets.length === 0) return;

    const devices = await fetchPushDevices(supabase, { userIds: targets, houseIds: [p.houseId] });
    const money = `${p.currency}${p.amount.toFixed(2)}`;
    const messages: PushMessage[] = [];
    for (const d of devices) {
      const copy = instantPushCopy('bill_added', normalizeLang(d.language), {
        billTitle: p.merchant,
        money,
      });
      if (!copy) continue;
      messages.push({
        to: d.token,
        title: copy.title,
        body: copy.body,
        data: { screen: 'bills' },
        sound: 'default',
        priority: 'high',
        web: d.web,
      });
    }
    if (messages.length > 0) await sendPush(supabase, messages);
  } catch (err) {
    console.warn('[payment-capture] housemate push failed', err);
  }
}
