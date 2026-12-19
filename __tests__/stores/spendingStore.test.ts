import { useSpendingStore, type MonthSpend } from '@stores/spendingStore';
import { ok, fail } from '../__helpers__/supabaseMock';

const mockFrom = jest.fn();
const mockInvoke = jest.fn();

jest.mock('@lib/supabase', () => ({
  supabase: {
    from: (...args: unknown[]): unknown => mockFrom(...args),
    functions: {
      invoke: (...args: unknown[]): unknown => mockInvoke(...args),
    },
  },
}));

jest.mock('@lib/errorTracking', () => ({ captureError: jest.fn() }));

const mockAuth: { houseId: string | null; profile: { id: string; name: string } | null } = {
  houseId: 'house-1',
  profile: { id: 'user-1', name: 'Lior' },
};
jest.mock('@stores/authStore', () => ({
  useAuthStore: {
    getState: (): typeof mockAuth => mockAuth,
  },
}));

function currentMonthDate(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-15`;
}

function monthKeyAgo(n: number): string {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth() - n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function month(overrides: Partial<MonthSpend> = {}): MonthSpend {
  const monthKey = currentMonthDate().slice(0, 7);
  return {
    month: monthKey,
    label: 'This month',
    total: 30,
    houseTotal: 90,
    categories: [{ name: 'internet', icon: 'wifi', color: '#000000', amount: 30, isHouse: true }],
    houseCategories: [
      { name: 'internet', icon: 'wifi', color: '#000000', amount: 90, isHouse: true },
    ],
    billsByCategory: {},
    ...overrides,
  };
}

beforeEach(() => {
  useSpendingStore.setState({
    months: [],
    isLoading: false,
    error: null,
    insight: null,
    insightError: null,
    insightLoading: false,
    insightMonth: null,
    insightCurrency: null,
    insightUser: null,
  });
  mockFrom.mockReset();
  mockInvoke.mockReset();
  mockAuth.houseId = 'house-1';
  mockAuth.profile = { id: 'user-1', name: 'Lior' };
});

describe('spendingStore', () => {
  it('calculates the current user share from UUID split_between values', async () => {
    mockFrom.mockImplementation((table: string): unknown => {
      if (table === 'bills') {
        return ok([
          {
            id: 'bill-1',
            title: 'Internet',
            amount: 90,
            paid_by: 'user-2',
            split_between: ['user-1', 'user-2', 'user-3'],
            date: currentMonthDate(),
            category: 'Internet',
          },
        ]);
      }

      if (table === 'household_payments') return ok([]);

      return ok([]);
    });

    await useSpendingStore.getState().load('house-1', 'Lior');

    const current = useSpendingStore.getState().months[0];
    expect(current.houseTotal).toBeCloseTo(90);
    expect(current.total).toBeCloseTo(30);
    expect(current.categories[0].name).toBe('internet');
  });

  it('counts "just me" phone payments in your own spending only', async () => {
    const chains: Record<string, ReturnType<typeof ok>> = {};
    mockFrom.mockImplementation((table: string): unknown => {
      if (table === 'bills') {
        return ok([
          {
            id: 'bill-1',
            title: 'Internet',
            amount: 90,
            paid_by: 'user-2',
            split_between: ['user-1', 'user-2', 'user-3'],
            date: currentMonthDate(),
            category: 'Internet',
          },
        ]);
      }
      if (table === 'pending_payments') {
        chains.pending = ok([
          {
            id: 'pp-1',
            amount: '40.00',
            merchant: 'Shufersal Deal',
            paid_at: `${currentMonthDate()}T10:00:00Z`,
          },
          {
            id: 'pp-2',
            amount: 12,
            merchant: 'Random Kiosk',
            paid_at: `${currentMonthDate()}T11:00:00Z`,
          },
        ]);
        return chains.pending;
      }
      return ok([]);
    });

    await useSpendingStore.getState().load('house-1', 'Lior');

    const current = useSpendingStore.getState().months[0];
    // Your share of the house bill (30) plus your own 40 + 12.
    expect(current.total).toBeCloseTo(82);
    expect(current.categories.find((c) => c.name === 'groceries')?.amount).toBeCloseTo(40);
    expect(current.categories.find((c) => c.name === 'other')?.amount).toBeCloseTo(12);
    // The house view never shows them.
    expect(current.houseTotal).toBeCloseTo(90);
    expect(chains.pending.eq).toHaveBeenCalledWith('user_id', 'user-1');
    expect(chains.pending.eq).toHaveBeenCalledWith('status', 'personal');
  });

  it('still shows your spending when "just me" payments fail to load', async () => {
    mockFrom.mockImplementation((table: string): unknown => {
      if (table === 'pending_payments') return fail('no table yet');
      if (table === 'bills') {
        return ok([
          {
            id: 'bill-1',
            title: 'Internet',
            amount: 90,
            paid_by: 'user-2',
            split_between: ['user-1', 'user-2', 'user-3'],
            date: currentMonthDate(),
            category: 'Internet',
          },
        ]);
      }
      return ok([]);
    });
    await useSpendingStore.getState().load('house-1', 'Lior');
    expect(useSpendingStore.getState().error).toBeNull();
    expect(useSpendingStore.getState().months[0].total).toBeCloseTo(30);
  });

  it('shows nothing from a load that finishes after you sign out', async () => {
    mockFrom.mockImplementation((table: string): unknown => {
      if (table === 'pending_payments') {
        // Sign-out happens while the load is still on its way.
        mockAuth.houseId = null;
        mockAuth.profile = null;
        return ok([
          { id: 'pp-1', amount: 40, merchant: 'Aroma', paid_at: `${currentMonthDate()}T10:00:00Z` },
        ]);
      }
      return ok([]);
    });
    await useSpendingStore.getState().load('house-1', 'Lior');
    expect(useSpendingStore.getState().months).toEqual([]);
  });

  it('drops an insight that arrives after sign-out', async () => {
    useSpendingStore.setState({ months: [month()] });
    let finish: (v: unknown) => void = () => undefined;
    mockInvoke.mockReturnValue(new Promise((r) => (finish = r)));
    const pending = useSpendingStore.getState().fetchInsight('house-1', 'Lior', '$');
    useSpendingStore.getState().reset();
    finish({ data: { insight: 'Private analysis' }, error: null });
    await pending;
    expect(useSpendingStore.getState().insight).toBeNull();
    expect(useSpendingStore.getState().insightLoading).toBe(false);
  });

  it('stores an insight when the Edge Function succeeds', async () => {
    const current = month();
    useSpendingStore.setState({ months: [current], insightError: 'Old error' });
    mockInvoke.mockResolvedValue({
      data: { insight: 'Internet is the biggest cost this month.' },
      error: null,
    });

    await useSpendingStore.getState().fetchInsight('house-1', 'Lior', '$');

    expect(mockInvoke).toHaveBeenCalledWith('spending-analysis', {
      body: { months: [current], userName: 'Lior', currency: '$' },
    });
    expect(useSpendingStore.getState().insight).toBe('Internet is the biggest cost this month.');
    expect(useSpendingStore.getState().insightError).toBeNull();
  });

  it('keeps spending visible and stores an AI-specific error when insight fails', async () => {
    useSpendingStore.setState({ months: [month()], error: null });
    mockInvoke.mockResolvedValue({
      data: {
        error: 'AI analysis is not connected yet. Add ANTHROPIC_API_KEY in Supabase secrets.',
      },
      error: null,
    });

    await useSpendingStore.getState().fetchInsight('house-1', 'Lior', '$');

    expect(useSpendingStore.getState().error).toBeNull();
    expect(useSpendingStore.getState().insight).toBeNull();
    expect(useSpendingStore.getState().insightError).toBe(
      'AI analysis is not connected yet. Add the Claude API key in Supabase secrets.'
    );
  });
  it('splits a bimonthly recurring payment across the two covered months', async () => {
    mockFrom.mockImplementation((table: string): unknown => {
      if (table === 'household_payments') {
        return ok([
          {
            id: 'pay-1',
            amount: 200,
            paid_at: currentMonthDate(),
            recurring_bills: { name: 'Water', assigned_to: 'user-1', frequency: 'bimonthly' },
          },
        ]);
      }
      return ok([]);
    });

    await useSpendingStore.getState().load('house-1', 'Lior');

    const [current, previous] = useSpendingStore.getState().months;
    // 200 over two months → 100 each, credited to the assignee (the current user).
    expect(current.houseTotal).toBeCloseTo(100);
    expect(current.total).toBeCloseTo(100);
    expect(previous.houseTotal).toBeCloseTo(100);
    expect(current.categories[0].name).toBe('water');
    // Drill-down says which months the payment covers (last month + this one).
    const slice = current.billsByCategory['water'][0];
    expect(slice.title).toBe('Water');
    expect(slice.coverFrom).toBe(previous.month);
    expect(slice.coverTo).toBe(current.month);
  });

  it('uses the months a payment says it covers', async () => {
    const [cur, prev] = [monthKeyAgo(0), monthKeyAgo(1)];
    mockFrom.mockImplementation((table: string): unknown => {
      if (table === 'household_payments') {
        return ok([
          {
            id: 'pay-2',
            amount: 300,
            // Paid this month, but logged as covering last month and this one.
            paid_at: currentMonthDate(),
            coverage_start: `${prev}-01`,
            coverage_months: 2,
            recurring_bills: { name: 'Arnona', assigned_to: 'user-1', frequency: 'quarterly' },
          },
        ]);
      }
      return ok([]);
    });

    await useSpendingStore.getState().load('house-1', 'Lior');

    const [current, previous] = useSpendingStore.getState().months;
    expect(current.houseTotal).toBeCloseTo(150);
    expect(previous.houseTotal).toBeCloseTo(150);
    expect(current.billsByCategory['arnona'][0].coverFrom).toBe(prev);
    expect(current.billsByCategory['arnona'][0].coverTo).toBe(cur);
  });

  it('charges the user only their share of a recurring bill split across housemates', async (): Promise<void> => {
    // Real-world arnona case: ₪777 bimonthly, shared by all 3 housemates.
    mockFrom.mockImplementation((table: string): unknown => {
      if (table === 'household_payments') {
        return ok([
          {
            id: 'pay-1',
            amount: 777,
            paid_at: currentMonthDate(),
            split_between: [], // empty → split among all current housemates
            recurring_bills: { name: 'ארנונה', assigned_to: 'user-1', frequency: 'bimonthly' },
          },
        ]);
      }
      if (table === 'house_members') {
        return ok([{ user_id: 'user-1' }, { user_id: 'user-2' }, { user_id: 'user-3' }]);
      }
      return ok([]);
    });

    await useSpendingStore.getState().load('house-1', 'Lior');

    const current = useSpendingStore.getState().months[0];
    // House view: 777 over two months → 388.50/month for the whole house.
    expect(current.houseTotal).toBeCloseTo(388.5);
    // Personal view: 388.50 ÷ 3 housemates → 129.50/month, not the full house slice.
    expect(current.total).toBeCloseTo(129.5);
  });

  it('honours an explicit split_between for a recurring bill', async (): Promise<void> => {
    // ₪777 bimonthly but only shared between two of the three housemates.
    mockFrom.mockImplementation((table: string): unknown => {
      if (table === 'household_payments') {
        return ok([
          {
            id: 'pay-1',
            amount: 777,
            paid_at: currentMonthDate(),
            split_between: ['user-1', 'user-2'],
            recurring_bills: { name: 'ארנונה', assigned_to: 'user-1', frequency: 'bimonthly' },
          },
        ]);
      }
      if (table === 'house_members') {
        return ok([{ user_id: 'user-1' }, { user_id: 'user-2' }, { user_id: 'user-3' }]);
      }
      return ok([]);
    });

    await useSpendingStore.getState().load('house-1', 'Lior');

    const current = useSpendingStore.getState().months[0];
    expect(current.houseTotal).toBeCloseTo(388.5);
    // 388.50 ÷ 2 people sharing → 194.25/month.
    expect(current.total).toBeCloseTo(194.25);
  });

  it('classifies a non-keyword recurring bill as a house bill', async (): Promise<void> => {
    mockFrom.mockImplementation((table: string): unknown => {
      if (table === 'household_payments') {
        return ok([
          {
            id: 'pay-1',
            amount: 388.5,
            paid_at: currentMonthDate(),
            recurring_bills: {
              name: 'Shared household fund',
              assigned_to: 'user-1',
              frequency: 'bimonthly',
            },
          },
        ]);
      }
      return ok([]);
    });

    await useSpendingStore.getState().load('house-1', 'Lior');

    const current = useSpendingStore.getState().months[0];
    const recurring = current.houseCategories.find(
      (c): boolean => c.name === 'shared household fund'
    );
    expect(recurring).toBeDefined();
    // Recurring household bills are house bills whatever they're named.
    expect(recurring?.isHouse).toBe(true);
  });

  it('classifies a one-off Hebrew utility bill (חשמל) as a house bill', async (): Promise<void> => {
    mockFrom.mockImplementation((table: string): unknown => {
      if (table === 'bills') {
        return ok([
          {
            id: 'bill-1',
            title: 'חשמל',
            amount: 120,
            paid_by: 'user-1',
            split_between: ['user-1'],
            date: currentMonthDate(),
            category: 'חשמל',
          },
        ]);
      }
      return ok([]);
    });

    await useSpendingStore.getState().load('house-1', 'Lior');

    const current = useSpendingStore.getState().months[0];
    expect(current.houseCategories.find((c): boolean => c.name === 'חשמל')?.isHouse).toBe(true);
  });

  it('leaves a non-house category (groceries) out of the house section', async (): Promise<void> => {
    mockFrom.mockImplementation((table: string): unknown => {
      if (table === 'bills') {
        return ok([
          {
            id: 'bill-1',
            title: 'Groceries',
            amount: 50,
            paid_by: 'user-1',
            split_between: ['user-1'],
            date: currentMonthDate(),
            category: 'Groceries',
          },
        ]);
      }
      return ok([]);
    });

    await useSpendingStore.getState().load('house-1', 'Lior');

    const current = useSpendingStore.getState().months[0];
    expect(current.houseCategories.find((c): boolean => c.name === 'groceries')?.isHouse).toBe(
      false
    );
  });

  it('does not credit recurring payments assigned to someone else to the user', async () => {
    mockFrom.mockImplementation((table: string): unknown => {
      if (table === 'household_payments') {
        return ok([
          {
            id: 'pay-1',
            amount: 300,
            paid_at: currentMonthDate(),
            recurring_bills: { name: 'Rent', assigned_to: 'user-2', frequency: 'monthly' },
          },
        ]);
      }
      return ok([]);
    });

    await useSpendingStore.getState().load('house-1', 'Lior');

    const current = useSpendingStore.getState().months[0];
    expect(current.houseTotal).toBeCloseTo(300);
    expect(current.total).toBe(0);
  });

  it('sets a user-facing error when the load query fails', async () => {
    mockFrom.mockImplementation(() => fail('db down'));

    await useSpendingStore.getState().load('house-1', 'Lior');

    const s = useSpendingStore.getState();
    expect(s.isLoading).toBe(false);
    expect(s.error).toBe('Failed to load spending data');
  });

  it('aborts the load when the house ID does not match auth', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await useSpendingStore.getState().load('another-house', 'Lior');

    expect(mockFrom).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('reuses the cached insight for the same month, user and currency', async () => {
    const current = month();
    useSpendingStore.setState({
      months: [current],
      insight: 'Cached insight',
      insightMonth: current.month,
      insightCurrency: '$',
      insightUser: 'Lior',
    });

    await useSpendingStore.getState().fetchInsight('house-1', 'Lior', '$');

    expect(mockInvoke).not.toHaveBeenCalled();
    expect(useSpendingStore.getState().insight).toBe('Cached insight');
  });

  it('refetches the insight when the currency changes', async () => {
    const current = month();
    useSpendingStore.setState({
      months: [current],
      insight: 'Cached insight',
      insightMonth: current.month,
      insightCurrency: '$',
      insightUser: 'Lior',
    });
    mockInvoke.mockResolvedValue({ data: { insight: 'Fresh in euros.' }, error: null });

    await useSpendingStore.getState().fetchInsight('house-1', 'Lior', '\u20ac');

    expect(mockInvoke).toHaveBeenCalled();
    expect(useSpendingStore.getState().insight).toBe('Fresh in euros.');
  });

  it('shows the generic AI message when the function returns an empty insight', async () => {
    useSpendingStore.setState({ months: [month()] });
    mockInvoke.mockResolvedValue({ data: { insight: '   ' }, error: null });

    await useSpendingStore.getState().fetchInsight('house-1', 'Lior', '$');

    expect(useSpendingStore.getState().insight).toBeNull();
    // Local errors that carry no recognised server reason fall back to the generic copy.
    expect(useSpendingStore.getState().insightError).toBe(
      'AI analysis is not available right now. Try again.'
    );
  });

  it('maps rate-limit errors to a friendly busy message', async () => {
    useSpendingStore.setState({ months: [month()] });
    mockInvoke.mockResolvedValue({ data: null, error: new Error('rate limit exceeded') });

    await useSpendingStore.getState().fetchInsight('house-1', 'Lior', '$');

    expect(useSpendingStore.getState().insightError).toBe(
      'AI analysis is busy right now. Try again in a minute.'
    );
  });

  it('is a no-op when there is no spending data yet', async () => {
    useSpendingStore.setState({ months: [] });

    await useSpendingStore.getState().fetchInsight('house-1', 'Lior', '$');

    expect(mockInvoke).not.toHaveBeenCalled();
  });
});

describe('spendingStore reset', () => {
  it('forgets the last person’s totals so the next sign-in starts clean', () => {
    useSpendingStore.setState({
      months: [{ month: '2026-12' } as never],
      isLoading: true,
      error: 'x',
      insight: 'private',
    });
    useSpendingStore.getState().reset();
    const s = useSpendingStore.getState();
    expect(s.months).toEqual([]);
    expect(s.isLoading).toBe(false);
    expect(s.error).toBeNull();
    expect(s.insight).toBeNull();
  });
});
