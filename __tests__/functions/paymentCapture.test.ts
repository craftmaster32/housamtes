// The Edge Function runs on Deno (URL imports, `.ts` import paths), which the
// app's TypeScript check can't follow — so load it at runtime and describe just
// what is tested here.
type Row = Record<string, unknown>;
type Db = Record<string, Row[]>;

interface CaptureResult {
  status: number;
  body: Record<string, unknown>;
}
interface CaptureModule {
  parseAmount: (raw: unknown) => number | null;
  cleanText: (raw: unknown, max: number) => string | null;
  parseSource: (raw: unknown) => string;
  readBearerToken: (h: string | null) => string | null;
  paymentCapturedCopy: (
    lang: 'en' | 'es' | 'he',
    p: { amount: number; currency: string; merchant: string }
  ) => { title: string; body: string };
  capturePayment: (
    supabase: FakeSupabase,
    token: string | null,
    body: unknown,
    now?: Date
  ) => Promise<CaptureResult>;
  MAX_PER_DAY: number;
}

// The shared push sender imports web-push the Deno way ('npm:…'); Jest can't
// resolve that, and these tests only exercise native (Expo) delivery.
jest.mock(
  'npm:web-push@3.6.7',
  () => ({ setVapidDetails: jest.fn(), sendNotification: jest.fn() }),
  { virtual: true }
);

const {
  parseAmount,
  cleanText,
  parseSource,
  readBearerToken,
  paymentCapturedCopy,
  capturePayment,
  MAX_PER_DAY,
} = jest.requireActual<CaptureModule>('../../supabase/functions/payment-capture/capture');

interface Query extends PromiseLike<{ data: unknown; error: unknown }> {
  select: (cols?: string) => Query;
  insert: (row: Row) => Query;
  eq: (k: string, v: unknown) => Query;
  in: (k: string, vs: unknown[]) => Query;
  gte: (k: string, v: string) => Query;
  limit: (n: number) => Query;
  single: () => Promise<{ data: unknown; error: unknown }>;
  maybeSingle: () => Promise<{ data: unknown; error: unknown }>;
}
interface FakeSupabase {
  from: (table: string) => Query;
  rpc: (fn: string, args: Row) => Promise<{ data: unknown; error: unknown }>;
}

let idSeq = 0;
function fakeSupabase(db: Db, failTable?: string): FakeSupabase {
  return {
    // Stands in for capture_pending_payment (same rules; its lock and SQL were
    // checked on Postgres). Uses p_paid_at as "now" so tests can move time.
    async rpc(_fn: string, a: Row): Promise<{ data: unknown; error: unknown }> {
      if (failTable === 'pending_payments') return { data: null, error: { message: 'boom' } };
      const now = new Date(String(a.p_paid_at)).getTime();
      const mine = (db.pending_payments ??= []).filter((r) => r.user_id === a.p_user_id);
      const dupe = mine.find(
        (r) =>
          Number(r.amount) === a.p_amount &&
          r.merchant === a.p_merchant &&
          new Date(String(r.created_at)).getTime() >= now - Number(a.p_window_seconds) * 1000
      );
      if (dupe) return { data: [{ payment_id: dupe.id, outcome: 'duplicate' }], error: null };
      const today = mine.filter(
        (r) => new Date(String(r.created_at)).getTime() >= now - 24 * 3600 * 1000
      );
      if (today.length >= Number(a.p_max_per_day)) {
        return { data: [{ payment_id: null, outcome: 'limited' }], error: null };
      }
      const row: Row = {
        id: `pp-${++idSeq}`,
        house_id: a.p_house_id,
        user_id: a.p_user_id,
        amount: a.p_amount,
        merchant: a.p_merchant,
        card: a.p_card,
        source: a.p_source,
        paid_at: a.p_paid_at,
        created_at: a.p_paid_at,
      };
      db.pending_payments.push(row);
      return { data: [{ payment_id: row.id, outcome: 'created' }], error: null };
    },
    from(table: string): Query {
      const filters: Array<(r: Row) => boolean> = [];
      let inserted: Row | null = null;
      let limit = Infinity;
      const err = failTable === table ? { message: 'boom' } : null;
      const rows = (): Row[] =>
        (db[table] ?? []).filter((r) => filters.every((f) => f(r))).slice(0, limit);
      const where = (f: (r: Row) => boolean): Query => {
        filters.push(f);
        return q;
      };
      const q: Query = {
        select: () => q,
        insert: (row) => {
          if (!err) {
            inserted = { id: `pp-${++idSeq}`, created_at: row.paid_at, ...row };
            (db[table] ??= []).push(inserted);
          }
          return q;
        },
        eq: (k, v) => where((r) => r[k] === v),
        in: (k, vs) => where((r) => vs.includes(r[k])),
        gte: (k, v) => where((r) => r[k] != null && String(r[k]) >= v),
        limit: (n) => {
          limit = n;
          return q;
        },
        single: async () =>
          err ? { data: null, error: err } : { data: inserted ?? rows()[0] ?? null, error: null },
        maybeSingle: async () =>
          err ? { data: null, error: err } : { data: rows()[0] ?? null, error: null },
        then: (res, rej) =>
          Promise.resolve(err ? { data: null, error: err } : { data: rows(), error: null }).then(
            res,
            rej
          ),
      };
      return q;
    },
  };
}

const KEY = '11111111-2222-4333-8444-555555555555';
const NOW = new Date('2026-12-18T10:00:00Z');

function baseDb(extra: Partial<Db> = {}): Db {
  return {
    profiles: [
      { id: 'lior', payment_capture_token: KEY },
      { id: 'dana', payment_capture_token: '99999999-2222-4333-8444-555555555555' },
    ],
    house_members: [
      { house_id: 'h1', user_id: 'lior' },
      { house_id: 'h1', user_id: 'dana' },
    ],
    houses: [{ id: 'h1', currency: '₪' }],
    pending_payments: [],
    push_tokens: [
      { house_id: 'h1', user_id: 'lior', token: 'tok-lior', language: 'en' },
      { house_id: 'h1', user_id: 'dana', token: 'tok-dana', language: 'he' },
    ],
    web_push_subscriptions: [],
    ...extra,
  };
}

const fetchMock = jest.fn();
type Push = { to: string; title: string; body: string; data: Record<string, string> };
const pushes = (): Push[] => fetchMock.mock.calls.flatMap((c) => JSON.parse(c[1].body) as Push[]);

beforeEach(() => {
  fetchMock.mockReset().mockImplementation(async (_url: string, init: { body: string }) => ({
    ok: true,
    json: async (): Promise<unknown> => ({
      data: (JSON.parse(init.body) as unknown[]).map(() => ({ status: 'ok' })),
    }),
  }));
  global.fetch = fetchMock as unknown as typeof fetch;
});

describe('parseAmount', () => {
  it.each([
    ['42.50', 42.5],
    ['₪42.50', 42.5],
    ['42,50 ₪', 42.5],
    ['ILS 1,234.56', 1234.56],
    ['1.234,56 €', 1234.56],
    ['1,234', 1234],
    ['1 234,50', 1234.5],
    ['$7', 7],
    ['₪42.50 with Visa ••1234', 42.5],
    ['12.345', 12.35],
    [42.5, 42.5],
    [19.999, 20],
  ])('reads %p as %p', (raw, expected) => {
    expect(parseAmount(raw)).toBe(expected);
  });

  it.each([
    [''],
    ['abc'],
    ['0'],
    ['-42.50'],
    ['−₪42'],
    ['(42.00)'],
    ['Refund -₪42'],
    [-5],
    [0],
    [Number.NaN],
    ['100001'],
    [null],
    [undefined],
    [{}],
  ])('rejects %p', (raw) => {
    expect(parseAmount(raw)).toBeNull();
  });
});

describe('input cleaning', () => {
  it('trims, collapses spaces, drops control and direction characters, caps length', () => {
    expect(cleanText('  Shufersal \n  Deal\u0007 ', 120)).toBe('Shufersal Deal');
    expect(cleanText('\u202eevil', 120)).toBe('evil');
    expect(cleanText('x'.repeat(200), 120)).toHaveLength(120);
    expect(cleanText('   ', 120)).toBeNull();
    expect(cleanText(undefined, 120)).toBeNull();
  });

  it('knows Google Pay from Apple Pay and defaults to Apple Pay', () => {
    expect(parseSource('google_pay')).toBe('google_pay');
    expect(parseSource('Google Wallet')).toBe('google_pay');
    expect(parseSource('other')).toBe('other');
    expect(parseSource(undefined)).toBe('apple_pay');
    expect(parseSource('nonsense')).toBe('apple_pay');
  });

  it('reads the key from the Authorization header', () => {
    expect(readBearerToken(`Bearer ${KEY}`)).toBe(KEY);
    expect(readBearerToken(`bearer   ${KEY} `)).toBe(KEY);
    expect(readBearerToken(null)).toBeNull();
    expect(readBearerToken('Bearer ')).toBeNull();
  });

  it('writes the notification in each language', () => {
    const p = { amount: 42.5, currency: '₪', merchant: 'Shufersal' };
    expect(paymentCapturedCopy('en', p).body).toBe(
      '₪42.50 at Shufersal. Add it to house bills? Tap to add it.'
    );
    expect(paymentCapturedCopy('he', p).body).toContain('₪42.50 ב-Shufersal');
    expect(paymentCapturedCopy('es', { ...p, amount: 7 }).body).toContain('₪7 en Shufersal');
  });
});

describe('capturePayment', () => {
  it('saves a private pending payment and pings only the payer', async () => {
    const db = baseDb();
    const res = await capturePayment(
      fakeSupabase(db),
      KEY,
      { amount: '₪42.50', merchant: ' Shufersal ', card: 'Visa', source: 'apple_pay' },
      NOW
    );

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(db.pending_payments).toHaveLength(1);
    expect(db.pending_payments[0]).toMatchObject({
      house_id: 'h1',
      user_id: 'lior',
      amount: 42.5,
      merchant: 'Shufersal',
      card: 'Visa',
      source: 'apple_pay',
      paid_at: NOW.toISOString(),
    });
    expect(pushes().map((p) => p.to)).toEqual(['tok-lior']);
    expect(pushes()[0].body).toBe('₪42.50 at Shufersal. Add it to house bills? Tap to add it.');
    expect(pushes()[0].data).toMatchObject({ screen: 'bills', open: 'pending_payments' });
  });

  it('uses "Payment" when the phone sends no shop name', async () => {
    const db = baseDb();
    await capturePayment(fakeSupabase(db), KEY, { amount: 10 }, NOW);
    expect(db.pending_payments[0].merchant).toBe('Payment');
  });

  it('refuses a missing, malformed or unknown key without saving anything', async () => {
    const db = baseDb();
    const body = { amount: '10', merchant: 'X' };
    expect((await capturePayment(fakeSupabase(db), null, body, NOW)).status).toBe(401);
    expect((await capturePayment(fakeSupabase(db), 'not-a-key', body, NOW)).status).toBe(401);
    expect(
      (await capturePayment(fakeSupabase(db), 'aaaaaaaa-2222-4333-8444-555555555555', body, NOW))
        .status
    ).toBe(401);
    expect(db.pending_payments).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses an amount it cannot read', async () => {
    const db = baseDb();
    const res = await capturePayment(fakeSupabase(db), KEY, { amount: 'free', merchant: 'X' }, NOW);
    expect(res.status).toBe(400);
    expect(db.pending_payments).toHaveLength(0);
  });

  it('says so when the payer is not in a house', async () => {
    const db = baseDb({ house_members: [] });
    const res = await capturePayment(fakeSupabase(db), KEY, { amount: '5', merchant: 'X' }, NOW);
    expect(res.status).toBe(409);
    expect(db.pending_payments).toHaveLength(0);
  });

  it('treats the same payment sent twice within 2 minutes as one', async () => {
    const db = baseDb();
    const sb = fakeSupabase(db);
    const first = await capturePayment(sb, KEY, { amount: '42.50', merchant: 'Shufersal' }, NOW);
    const again = await capturePayment(
      sb,
      KEY,
      { amount: '₪42.50', merchant: 'Shufersal' },
      new Date(NOW.getTime() + 60_000)
    );
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ duplicate: true, id: first.body.id });
    expect(db.pending_payments).toHaveLength(1);
    expect(pushes()).toHaveLength(1);

    // A real second coffee 5 minutes later is a new payment.
    await capturePayment(
      sb,
      KEY,
      { amount: '42.50', merchant: 'Shufersal' },
      new Date(NOW.getTime() + 5 * 60_000)
    );
    expect(db.pending_payments).toHaveLength(2);
  });

  it('makes one payment when the phone sends the same one twice at once', async () => {
    const db = baseDb();
    const sb = fakeSupabase(db);
    const body = { amount: '42.50', merchant: 'Shufersal' };
    const [a, b] = await Promise.all([
      capturePayment(sb, KEY, body, NOW),
      capturePayment(sb, KEY, body, NOW),
    ]);
    expect(db.pending_payments).toHaveLength(1);
    expect([a.body.duplicate, b.body.duplicate].filter(Boolean)).toHaveLength(1);
    expect(a.body.id).toBe(b.body.id);
    expect(pushes()).toHaveLength(1);
  });

  it('stops after the daily cap so a leaked key cannot flood notifications', async () => {
    const recent = Array.from({ length: MAX_PER_DAY }, (_, i) => ({
      id: `old-${i}`,
      user_id: 'lior',
      house_id: 'h1',
      amount: i + 1,
      merchant: `Shop ${i}`,
      created_at: new Date(NOW.getTime() - 60 * 60_000).toISOString(),
    }));
    const db = baseDb({ pending_payments: recent });
    const res = await capturePayment(fakeSupabase(db), KEY, { amount: '3.33', merchant: 'X' }, NOW);
    expect(res.status).toBe(429);
    expect(db.pending_payments).toHaveLength(MAX_PER_DAY);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still saves the payment when the notification fails', async () => {
    fetchMock.mockReset().mockRejectedValue(new Error('offline'));
    const db = baseDb();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await capturePayment(
      fakeSupabase(db),
      KEY,
      { amount: '8', merchant: 'Aroma' },
      NOW
    );
    warn.mockRestore();
    errSpy.mockRestore();
    expect(res.status).toBe(200);
    expect(db.pending_payments).toHaveLength(1);
  });

  it('reports a save failure instead of pretending it worked', async () => {
    const db = baseDb();
    const res = await capturePayment(
      fakeSupabase(db, 'pending_payments'),
      KEY,
      { amount: '8', merchant: 'Aroma' },
      NOW
    );
    expect(res.status).toBe(500);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
