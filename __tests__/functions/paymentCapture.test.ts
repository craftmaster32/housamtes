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
  choiceMessage: (
    lang: 'en' | 'es' | 'he',
    outcome: string,
    p: { amount: number; currency: string; merchant: string; people?: number }
  ) => string;
  MAX_PER_DAY: number;
}
interface SharedModule {
  parseChoice: (v: unknown) => 'shared' | 'personal' | 'ignore' | null;
  dayIn: (moment: Date | string, tz: string | null | undefined) => string;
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
  choiceMessage,
  MAX_PER_DAY,
} = jest.requireActual<CaptureModule>('../../supabase/functions/payment-capture/capture');
const { parseChoice, dayIn } = jest.requireActual<SharedModule>(
  '../../supabase/functions/payment-capture/shared'
);

interface Query extends PromiseLike<{ data: unknown; error: unknown }> {
  select: (cols?: string) => Query;
  insert: (row: Row) => Query;
  eq: (k: string, v: unknown) => Query;
  in: (k: string, vs: unknown[]) => Query;
  gte: (k: string, v: string) => Query;
  not: (k: string, op: string, v: unknown) => Query;
  order: (k: string, o?: { ascending?: boolean }) => Query;
  limit: (n: number) => Query;
  single: () => Promise<{ data: unknown; error: unknown }>;
  maybeSingle: () => Promise<{ data: unknown; error: unknown }>;
}
interface FakeSupabase {
  from: (table: string) => Query;
  rpc: (fn: string, args: Row) => Promise<{ data: unknown; error: unknown }>;
}

let idSeq = 0;
function fakeSupabase(db: Db, failTable?: string, beforeRpc?: () => void): FakeSupabase {
  return {
    // Stands in for capture_pending_payment (same rules; its lock and SQL were
    // checked on Postgres). Uses p_paid_at as "now" so tests can move time.
    async rpc(_fn: string, a: Row): Promise<{ data: unknown; error: unknown }> {
      if (failTable === 'pending_payments') return { data: null, error: { message: 'boom' } };
      beforeRpc?.();
      const now = new Date(String(a.p_paid_at)).getTime();
      const mine = (db.pending_payments ??= []).filter((r) => r.user_id === a.p_user_id);
      const dupe = mine.find(
        (r) =>
          Number(r.amount) === a.p_amount &&
          r.merchant === a.p_merchant &&
          new Date(String(r.created_at)).getTime() >= now - Number(a.p_window_seconds) * 1000
      );
      if (dupe) {
        return {
          data: [{ payment_id: dupe.id, outcome: 'duplicate', bill_id: null }],
          error: null,
        };
      }
      const today = mine.filter(
        (r) => new Date(String(r.created_at)).getTime() >= now - 24 * 3600 * 1000
      );
      if (today.length >= Number(a.p_max_per_day)) {
        return { data: [{ payment_id: null, outcome: 'limited' }], error: null };
      }
      const status = (a.p_status as string | undefined) ?? 'pending';
      if ((status === 'added') !== (a.p_bill != null)) {
        return { data: null, error: { message: 'bill needed only for shared' } };
      }
      let billId: string | null = null;
      let outcome = 'created';
      let finalStatus = status;
      if (a.p_bill) {
        // Re-checked under the settle-up lock in the real function.
        const member = (db.house_members ?? []).some(
          (m) => m.house_id === a.p_house_id && m.user_id === a.p_user_id
        );
        if (!member) {
          return {
            data: [{ payment_id: null, outcome: 'not_member', bill_id: null }],
            error: null,
          };
        }
        const settledThen = (db.settlement_payments ?? []).some(
          (sp) =>
            sp.house_id === a.p_house_id &&
            sp.covers_until != null &&
            String(sp.covers_until) >= String((a.p_bill as Row).date)
        );
        if (settledThen) {
          outcome = 'settled';
          finalStatus = 'pending';
        }
      }
      if (a.p_bill && finalStatus === 'added') {
        const b = a.p_bill as Row;
        billId = `bill-${++idSeq}`;
        (db.bills ??= []).push({
          id: billId,
          house_id: a.p_house_id,
          title: b.title,
          amount: a.p_amount,
          paid_by: a.p_user_id,
          split_between: b.split_between,
          split_type: 'equal',
          category: b.category,
          date: b.date,
        });
      }
      const row: Row = {
        id: `pp-${++idSeq}`,
        status: finalStatus,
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
      return { data: [{ payment_id: row.id, outcome, bill_id: billId }], error: null };
    },
    from(table: string): Query {
      const filters: Array<(r: Row) => boolean> = [];
      let inserted: Row | null = null;
      let limit = Infinity;
      let sortKey: string | null = null;
      let ascending = true;
      const err = failTable === table ? { message: 'boom' } : null;
      const rows = (): Row[] => {
        const found = (db[table] ?? []).filter((r) => filters.every((f) => f(r)));
        if (sortKey) {
          const k = sortKey;
          found.sort((x, y) => String(x[k]).localeCompare(String(y[k])) * (ascending ? 1 : -1));
        }
        return found.slice(0, limit);
      };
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
        // Only `.not(col, 'is', null)` is used.
        not: (k) => where((r) => r[k] != null),
        order: (k, o) => {
          sortKey = k;
          ascending = o?.ascending ?? true;
          return q;
        },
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
      '₪42.50 at Shufersal. Shared, just me or ignore? Tap to choose.'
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
    expect(pushes()[0].body).toBe('₪42.50 at Shufersal. Shared, just me or ignore? Tap to choose.');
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

describe('choosing on the phone', () => {
  function sharedDb(extra: Partial<Db> = {}): Db {
    return baseDb({
      house_members: [
        { house_id: 'h1', user_id: 'lior', joined_at: '2026-01-01T08:00:00Z' },
        { house_id: 'h1', user_id: 'dana', joined_at: '2026-02-01T08:00:00Z' },
        // Joined after the payment day: not charged.
        { house_id: 'h1', user_id: 'noa', joined_at: '2026-12-25T08:00:00Z' },
      ],
      former_members: [
        // Moved out later today (Israel time): still pays for today.
        { house_id: 'h1', user_id: 'tom', left_at: '2026-12-18T20:00:00Z' },
        { house_id: 'h1', user_id: 'old', left_at: '2026-11-01T08:00:00Z' },
      ],
      houses: [{ id: 'h1', currency: '₪', timezone: 'Asia/Jerusalem' }],
      expense_categories: [
        { house_id: 'h1', name: 'Groceries' },
        { house_id: 'h1', name: 'Other' },
      ],
      settlement_payments: [],
      notification_preferences: [],
      bills: [],
      push_tokens: [
        { house_id: 'h1', user_id: 'lior', token: 'tok-lior', language: 'en' },
        { house_id: 'h1', user_id: 'dana', token: 'tok-dana', language: 'he' },
        { house_id: 'h1', user_id: 'noa', token: 'tok-noa', language: 'en' },
      ],
      ...extra,
    });
  }

  it('reads the menu word in English, Hebrew and Spanish', () => {
    expect(parseChoice('Shared')).toBe('shared');
    expect(parseChoice(' JUST ME ')).toBe('personal');
    expect(parseChoice('🏠 Shared')).toBe('shared');
    expect(parseChoice('רק אני')).toBe('personal');
    expect(parseChoice('משותף')).toBe('shared');
    expect(parseChoice('Ignorar')).toBe('ignore');
    expect(parseChoice('maybe')).toBeNull();
    expect(parseChoice(undefined)).toBeNull();
  });

  it('"Shared" makes the house bill right away and tells the others', async () => {
    const db = sharedDb();
    const res = await capturePayment(
      fakeSupabase(db),
      KEY,
      { amount: '₪90', merchant: 'Shufersal Deal', choice: 'Shared' },
      NOW
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, outcome: 'shared' });
    expect(res.body.message).toBe('Added ₪90 at Shufersal Deal to house bills, split between 3.');
    expect(db.bills).toHaveLength(1);
    expect(db.bills[0]).toMatchObject({
      house_id: 'h1',
      title: 'Shufersal Deal',
      amount: 90,
      paid_by: 'lior',
      category: 'Groceries',
      date: '2026-12-18',
      split_type: 'equal',
    });
    expect([...(db.bills[0].split_between as string[])].sort()).toEqual(['dana', 'lior', 'tom']);
    expect(db.pending_payments[0].status).toBe('added');
    // Everyone else who lives there gets the usual ping; the payer doesn't.
    expect(
      pushes()
        .map((p) => p.to)
        .sort()
    ).toEqual(['tok-dana', 'tok-noa']);
    expect(pushes().find((p) => p.to === 'tok-dana')?.body).toContain('Shufersal Deal');
  });

  it('respects housemates who turned off new-expense pings', async () => {
    const db = sharedDb({
      notification_preferences: [{ house_id: 'h1', user_id: 'noa', notify_bill_added: false }],
    });
    await capturePayment(
      fakeSupabase(db),
      KEY,
      { amount: 20, merchant: 'X', choice: 'shared' },
      NOW
    );
    expect(pushes().map((p) => p.to)).toEqual(['tok-dana']);
  });

  it('never makes two bills when the phone sends "Shared" twice', async () => {
    const db = sharedDb();
    const sb = fakeSupabase(db);
    const body = { amount: '42', merchant: 'Pizza', choice: 'shared' };
    await capturePayment(sb, KEY, body, NOW);
    const again = await capturePayment(sb, KEY, body, new Date(NOW.getTime() + 30_000));
    expect(again.body).toMatchObject({ outcome: 'duplicate', duplicate: true });
    expect(db.bills).toHaveLength(1);
  });

  it('leaves a payment on an already settled day for the app (which warns first)', async () => {
    const db = sharedDb({
      settlement_payments: [{ house_id: 'h1', covers_until: '2026-12-20' }],
    });
    const res = await capturePayment(
      fakeSupabase(db),
      KEY,
      { amount: 15, merchant: 'Pizza', choice: 'shared' },
      NOW
    );
    expect(res.body.outcome).toBe('settled');
    expect(db.bills).toHaveLength(0);
    expect(db.pending_payments[0].status).toBe('pending');
    expect(pushes().map((p) => p.to)).toEqual(['tok-lior']);
  });

  it('keeps the payment waiting if the bill cannot be worked out', async () => {
    const db = sharedDb();
    const res = await capturePayment(
      fakeSupabase(db, 'former_members'),
      KEY,
      { amount: 15, merchant: 'Pizza', choice: 'shared' },
      NOW
    );
    expect(res.body.outcome).toBe('pending');
    expect(db.bills).toHaveLength(0);
    expect(db.pending_payments[0].status).toBe('pending');
  });

  it('keeps it waiting if a settle-up lands while the bill is being worked out', async () => {
    const db = sharedDb();
    const res = await capturePayment(
      fakeSupabase(db, undefined, () => {
        db.settlement_payments.push({ house_id: 'h1', covers_until: '2026-12-18' });
      }),
      KEY,
      { amount: 15, merchant: 'Pizza', choice: 'shared' },
      NOW
    );
    expect(res.body.outcome).toBe('settled');
    expect(db.bills).toHaveLength(0);
    expect(db.pending_payments[0].status).toBe('pending');
    expect(pushes().map((p) => p.to)).toEqual(['tok-lior']);
  });

  it('makes no bill if the payer left the house meanwhile', async () => {
    const db = sharedDb();
    const res = await capturePayment(
      fakeSupabase(db, undefined, () => {
        db.house_members = db.house_members.filter((m) => m.user_id !== 'lior');
      }),
      KEY,
      { amount: 15, merchant: 'Pizza', choice: 'shared' },
      NOW
    );
    expect(res.status).toBe(409);
    expect(db.bills).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps it waiting when the house details cannot be read', async () => {
    const db = sharedDb();
    const res = await capturePayment(
      fakeSupabase(db, 'houses'),
      KEY,
      { amount: 15, merchant: 'Pizza', choice: 'shared' },
      NOW
    );
    expect(res.body.outcome).toBe('pending');
    expect(db.bills).toHaveLength(0);
  });

  it('pings no housemate when their ping settings cannot be read', async () => {
    const db = sharedDb();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await capturePayment(
      fakeSupabase(db, 'notification_preferences'),
      KEY,
      { amount: 15, merchant: 'Pizza', choice: 'shared' },
      NOW
    );
    warn.mockRestore();
    expect(res.body.outcome).toBe('shared');
    expect(db.bills).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('"Just me" saves it privately, with no bill and no pings', async () => {
    const db = sharedDb();
    const res = await capturePayment(
      fakeSupabase(db),
      KEY,
      { amount: '₪31.90', merchant: 'Aroma', choice: 'Just me' },
      NOW
    );
    expect(res.body).toMatchObject({ outcome: 'personal' });
    expect(res.body.message).toBe('Saved ₪31.90 at Aroma to your own spending.');
    expect(db.pending_payments[0]).toMatchObject({ status: 'personal', amount: 31.9 });
    expect(db.bills).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('"Ignore" saves nothing, but still checks the key', async () => {
    const db = sharedDb();
    const ok = await capturePayment(
      fakeSupabase(db),
      KEY,
      { amount: 5, merchant: 'X', choice: 'ignore' },
      NOW
    );
    expect(ok.body).toMatchObject({ ok: true, outcome: 'ignored' });
    expect(db.pending_payments).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
    const bad = await capturePayment(
      fakeSupabase(db),
      'nope',
      { amount: 5, choice: 'ignore' },
      NOW
    );
    expect(bad.status).toBe(401);
  });

  it('"page" saves it waiting, gives back its id for the quick page, and still pings', async () => {
    const db = sharedDb();
    const res = await capturePayment(
      fakeSupabase(db),
      KEY,
      { amount: 12, merchant: 'Wolt', choice: 'page' },
      NOW
    );
    expect(res.body.outcome).toBe('pending');
    expect(typeof res.body.id).toBe('string');
    expect(db.pending_payments[0]).toMatchObject({ status: 'pending', id: res.body.id });
    expect(db.bills).toHaveLength(0);
    expect(pushes().map((p) => p.to)).toEqual(['tok-lior']);
    expect(parseChoice('Page')).toBe('page');
  });

  it('treats an unknown word as no choice: it waits and pings the payer', async () => {
    const db = sharedDb();
    const res = await capturePayment(
      fakeSupabase(db),
      KEY,
      { amount: 5, merchant: 'X', choice: 'later' },
      NOW
    );
    expect(res.body.outcome).toBe('pending');
    expect(db.pending_payments[0].status).toBe('pending');
    expect(pushes().map((p) => p.to)).toEqual(['tok-lior']);
  });

  it('answers in the payer’s language', () => {
    const p = { amount: 12, currency: '₪', merchant: 'Aroma', people: 2 };
    expect(choiceMessage('he', 'shared', p)).toBe('₪12 ב-Aroma נוסף לחשבונות הבית, מתחלק בין 2.');
    expect(choiceMessage('es', 'personal', p)).toContain('gastos personales');
  });

  it('dates the bill in the house’s own time zone', () => {
    // 23:30 UTC on the 18th is already the 19th in Israel.
    expect(dayIn(new Date('2026-12-18T23:30:00Z'), 'Asia/Jerusalem')).toBe('2026-12-19');
    expect(dayIn(new Date('2026-12-18T23:30:00Z'), 'Not/AZone')).toBe('2026-12-19');
  });
});
