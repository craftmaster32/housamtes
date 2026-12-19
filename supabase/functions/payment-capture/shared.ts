// What a "Shared" phone payment becomes: the house bill's split and category,
// worked out on the server because the phone's Shortcut can't open the app.
//
// These mirror the app's own rules so a bill made here looks the same as one
// made with the Add button on the Bills screen:
// - split: utils/membership.ts (everyone who lived in the house that day)
// - category: utils/expenseCategory.ts (the built-in shop words; the app also
//   spots shopping-list items, which a shop name rarely is)
// A test (__tests__/functions/paymentCaptureShared.test.ts) checks they agree.

export interface MemberSpan {
  id: string;
  /** ISO timestamp or YYYY-MM-DD; null = unknown (treated as "from the start"). */
  joinedAt: string | null;
  /** ISO timestamp or YYYY-MM-DD; null = still in the house. */
  leftAt: string | null;
}

/** The calendar day (YYYY-MM-DD) of a moment in the house's time zone. */
export function dayIn(moment: Date | string, timeZone: string | null | undefined): string {
  const d = typeof moment === 'string' ? new Date(moment) : moment;
  const fmt = (tz: string | undefined): string =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  try {
    return fmt(timeZone || 'Asia/Jerusalem');
  } catch {
    // An unknown zone name: Israel is the app's home.
    return fmt('Asia/Jerusalem');
  }
}

/** Ids of everyone in the house on `date` (same rule as the app's membersOn). */
export function membersOn(members: MemberSpan[], date: string, timeZone?: string | null): string[] {
  const day = (ts: string): string => (ts.length <= 10 ? ts : dayIn(ts, timeZone));
  const joinDays = members
    .map((m) => (m.joinedAt ? day(m.joinedAt) : null))
    .filter((d): d is string => d !== null)
    .sort();
  const firstDay = joinDays[0];
  const on = firstDay !== undefined && date < firstDay ? firstDay : date;
  return members
    .filter((m) => (!m.joinedAt || day(m.joinedAt) <= on) && (!m.leftAt || day(m.leftAt) >= on))
    .map((m) => m.id);
}

/** Current members plus people who moved out (someone who came back counts once). */
export function toMemberSpans(
  current: { id: string; joinedAt: string | null }[],
  former: { id: string; leftAt: string | null }[]
): MemberSpan[] {
  const currentIds = new Set(current.map((m) => m.id));
  return [
    ...current.map((m) => ({ id: m.id, joinedAt: m.joinedAt ?? null, leftAt: null })),
    ...former
      .filter((f) => !currentIds.has(f.id))
      .map((f) => ({ id: f.id, joinedAt: null, leftAt: f.leftAt ?? null })),
  ];
}

// ── Category guess (same words as utils/expenseCategory.ts) ────────────────────
const LETTER = 'A-Za-z\\u00C0-\\u017F\\u0590-\\u05FF';
const SHORT_TERM = 3;
const escape = (term: string): string => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function words(terms: string[]): RegExp {
  const start = `(?:^|[^${LETTER}])`;
  const end = `(?=$|[^${LETTER}])`;
  const parts = terms.map((raw) => {
    if (raw.startsWith('=')) return `${start}${escape(raw.slice(1))}${end}`;
    if (raw.startsWith('^')) return `${start}${escape(raw.slice(1))}`;
    return raw.length <= SHORT_TERM ? `${start}${escape(raw)}` : escape(raw);
  });
  return new RegExp(parts.join('|'), 'i');
}

const DEFAULT_CATEGORY = 'Other';

// prettier-ignore
const RULES: Array<{ category: string; re: RegExp }> = [
  { category: 'Rent', re: words([
    '=rent', 'landlord', 'שכירות', 'שכר דירה', 'בעל הבית', 'alquiler', 'arriendo',
  ]) },
  { category: 'Electricity', re: words([
    'electricity', 'electric bill', 'electric company', 'power bill', 'חשמל', 'חברת החשמל', 'electricidad', '=luz',
  ]) },
  { category: 'Water', re: words([
    'water bill', 'water company', '=מים', 'חשבון מים', 'תאגיד מים', 'factura del agua', '=agua',
  ]) },
  { category: 'Internet', re: words([
    'internet', 'wifi', 'wi-fi', 'router', 'broadband', 'fiber', 'fibre', 'bezeq', 'hot net',
    'אינטרנט', 'ראוטר', 'נתב', 'בזק', 'סיבים', 'fibra', 'banda ancha',
  ]) },
  { category: 'Health', re: words([
    'pharmacy', 'doctor', 'dentist', 'medicine', 'super-pharm', 'superpharm', 'clinic',
    'בית מרקחת', 'רופא', 'רופאה', 'תרופות', 'תרופה', 'סופר פארם', 'מרפאה', 'farmacia', 'médico',
    'medico', 'dentista',
  ]) },
  { category: 'Transport', re: words([
    'taxi', '=uber', '=gett', '=bus', '=train', 'fuel', 'petrol', 'gas station', 'parking', 'rav kav',
    'flight', 'מונית', 'אוטובוס', 'רכבת', 'דלק', 'חניה', 'רב קו', 'רב-קו', 'טיסה', 'gasolina',
    '=tren', 'autobús', 'autobus', 'aparcamiento', 'vuelo',
  ]) },
  { category: 'Outside Food', re: words([
    'restaurant', 'pizza', 'takeaway', 'takeout', 'delivery', '=wolt', '10bis', 'sushi', 'burger',
    'cafe', 'café', 'coffee', 'dinner', 'lunch', 'breakfast', 'brunch', '=bar', 'falafel', 'shawarma',
    'מסעדה', 'פיצה', 'משלוח', 'וולט', 'סושי', 'המבורגר', 'ארוחת', 'קפה', 'בית קפה', '=בר',
    'פלאפל', 'שווארמה', 'restaurante', '=cena', 'almuerzo', 'desayuno', 'hamburguesa',
  ]) },
  { category: 'Entertainment', re: words([
    'cinema', 'movie', 'netflix', 'spotify', 'disney', 'concert', 'tickets', 'party', '=games',
    'museum', 'קולנוע', 'סרט', 'נטפליקס', 'ספוטיפיי', 'הופעה', 'כרטיסים', 'מסיבה',
    'מוזיאון', '=cine', 'película', 'entradas', 'fiesta', 'concierto', 'museo',
  ]) },
  { category: 'Groceries', re: words([
    'supermarket', 'grocer', 'shufersal', 'rami levy', 'victory', 'yochananof', 'osher ad',
    'tiv taam', '=mega', 'weekly shop', 'שופרסל', 'רמי לוי', 'ויקטורי', 'יוחננוף', 'אושר עד',
    'טיב טעם', '=סופר', 'מכולת', 'קניות', 'supermercado', 'mercadona', 'compra',
  ]) },
];

/**
 * The house category for a shop name: a house category named in it first
 * ("Gym Plus" → Gym), then the built-in shop words ("Shufersal" → Groceries),
 * else "Other" (or the house's first category). Only returns categories the
 * house has.
 */
export function guessCategory(merchant: string, available: string[]): string {
  const text = merchant.trim();
  const has = (name: string): string | undefined =>
    available.find((a) => a.toLowerCase() === name.toLowerCase());
  const fallback = has(DEFAULT_CATEGORY) ?? available[0] ?? DEFAULT_CATEGORY;
  if (!text) return fallback;
  const named = available
    .filter((a) => a.trim() && a.toLowerCase() !== DEFAULT_CATEGORY.toLowerCase())
    .sort((a, b) => b.length - a.length)
    .find((a) => words([`^${a.trim()}`]).test(text));
  if (named) return named;
  for (const rule of RULES) {
    if (rule.re.test(text)) {
      const match = has(rule.category);
      if (match) return match;
    }
  }
  return fallback;
}

// ── What the person picked on the phone ──────────────────────────────────────
// 'page': the Shortcut opens the Housemates quick page next, so the payment
// just waits there for the choice — no ping (it would be a second ask).
export type PaymentChoice = 'shared' | 'personal' | 'ignore' | 'page';

// The words people type into the Shortcut's list, in English, Hebrew and Spanish.
const CHOICE_WORDS: Record<PaymentChoice, string[]> = {
  shared: [
    'shared',
    'share',
    'house',
    'split',
    'משותף',
    'לבית',
    'בית',
    'compartido',
    'compartir',
    'casa',
  ],
  personal: [
    'personal',
    'just me',
    'me',
    'mine',
    'solo',
    'רק אני',
    'אישי',
    'שלי',
    'solo yo',
    'solo para mí',
    'para mí',
  ],
  ignore: ['ignore', 'skip', 'none', 'no', 'התעלם', 'דלג', 'לא', 'ignorar', 'omitir', 'nada'],
  page: ['page', 'quick page', 'open'],
};

/** The choice in a request, or null when there is none (then: wait + ping, as before). */
export function parseChoice(value: unknown): PaymentChoice | null {
  if (typeof value !== 'string') return null;
  const text = value
    .normalize('NFC')
    .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '')
    .trim()
    .toLowerCase();
  if (!text) return null;
  for (const choice of Object.keys(CHOICE_WORDS) as PaymentChoice[]) {
    if (CHOICE_WORDS[choice].includes(text)) return choice;
  }
  return null;
}
