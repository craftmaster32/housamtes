// The server's "Shared" bill must look like one made with the app's Add button.
// The Edge Function can't import the app's helpers (it runs on Deno), so it
// keeps its own copies; these checks keep the two in step.
import { guessExpenseCategory, defaultExpenseCategory } from '@utils/expenseCategory';
import { defaultSplitOn, toMemberSpans as appSpans } from '@utils/membership';

interface SharedModule {
  guessCategory: (merchant: string, available: string[]) => string;
  membersOn: (
    members: Array<{ id: string; joinedAt: string | null; leftAt: string | null }>,
    date: string,
    tz?: string | null
  ) => string[];
  toMemberSpans: (
    current: { id: string; joinedAt: string | null }[],
    former: { id: string; leftAt: string | null }[]
  ) => Array<{ id: string; joinedAt: string | null; leftAt: string | null }>;
}
const server = jest.requireActual<SharedModule>('../../supabase/functions/payment-capture/shared');

const CATEGORIES = [
  'Rent',
  'Electricity',
  'Water',
  'Internet',
  'Groceries',
  'Outside Food',
  'Transport',
  'Health',
  'Entertainment',
  'Gym',
  'Other',
];

describe('server copy of the category guess', () => {
  it.each([
    'Shufersal Deal',
    'RAMI LEVY',
    'Wolt',
    'Aroma Cafe',
    'Super-Pharm',
    'Gett',
    'Netflix.com',
    'Bezeq',
    'Gym Plus',
    'Paz fuel station',
    'Random Shop Ltd',
    'שופרסל',
    'מסעדת הדג',
    'Mercadona',
    '',
  ])('agrees with the app for %p', (merchant) => {
    const app = guessExpenseCategory(merchant, CATEGORIES) ?? defaultExpenseCategory(CATEGORIES);
    expect(server.guessCategory(merchant, CATEGORIES)).toBe(app);
  });

  it('only picks categories the house has', () => {
    expect(server.guessCategory('Shufersal', ['Food', 'Other'])).toBe('Other');
    expect(server.guessCategory('Shufersal', ['Food'])).toBe('Food');
  });
});

describe('server copy of "who lived here that day"', () => {
  const current = [
    { id: 'a', joinedAt: '2026-01-01T08:00:00Z' },
    { id: 'b', joinedAt: '2026-06-10' },
    { id: 'c', joinedAt: null },
  ];
  const former = [
    { id: 'd', leftAt: '2026-06-01T08:00:00Z' },
    { id: 'a', leftAt: '2025-12-01' },
  ];
  it.each(['2025-06-01', '2026-05-31', '2026-06-01', '2026-06-09', '2026-06-10', '2026-12-18'])(
    'agrees with the app on %p',
    (date) => {
      const all = ['a', 'b', 'c', 'd'];
      const app = defaultSplitOn(appSpans(current, former), all, date).sort();
      const mine = server.membersOn(server.toMemberSpans(current, former), date, 'UTC').sort();
      expect(mine).toEqual(app);
    }
  );
});
