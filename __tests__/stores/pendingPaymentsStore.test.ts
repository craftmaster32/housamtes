/**
 * QA — pendingPaymentsStore
 *
 * Phone payments (Apple Pay / Google Pay) waiting to be added as bills:
 * loading only the pending ones, hiding one (and bringing it back if the save
 * fails, but never into someone else's list), and turning one into a bill in
 * one all-or-nothing database step.
 */
const mockFrom = jest.fn();
const mockRpc = jest.fn();

jest.mock('@lib/supabase', () => ({
  supabase: {
    from: (...a: unknown[]): unknown => mockFrom(...a),
    rpc: (...a: unknown[]): unknown => mockRpc(...a),
  },
}));
jest.mock('@lib/errorTracking', () => ({ captureError: jest.fn() }));

import { usePendingPaymentsStore } from '@stores/pendingPaymentsStore';
import { dbResult } from '../__helpers__/supabaseMock';

const row = (id: string, amount: string, merchant: string): Record<string, unknown> => ({
  id,
  amount,
  merchant,
  card: null,
  source: 'apple_pay',
  paid_at: '2026-12-18T10:00:00Z',
});

beforeEach(() => {
  mockFrom.mockReset();
  mockRpc.mockReset();
  usePendingPaymentsStore.getState().reset();
});

describe('pendingPaymentsStore', () => {
  it('loads pending payments for the house with numbers as numbers', async () => {
    const chain = dbResult({ data: [row('p1', '42.50', 'Shufersal')], error: null });
    mockFrom.mockReturnValue(chain);

    await usePendingPaymentsStore.getState().load('house-1');

    expect(mockFrom).toHaveBeenCalledWith('pending_payments');
    expect(chain.eq).toHaveBeenCalledWith('house_id', 'house-1');
    expect(chain.eq).toHaveBeenCalledWith('status', 'pending');
    expect(usePendingPaymentsStore.getState().payments).toEqual([
      {
        id: 'p1',
        amount: 42.5,
        merchant: 'Shufersal',
        card: null,
        source: 'apple_pay',
        paidAt: '2026-12-18T10:00:00Z',
      },
    ]);
    expect(usePendingPaymentsStore.getState().error).toBeNull();
  });

  it('shows a plain error when loading fails', async () => {
    mockFrom.mockReturnValue(dbResult({ data: null, error: { message: 'down' } }));
    await usePendingPaymentsStore.getState().load('house-1');
    expect(usePendingPaymentsStore.getState().error).toBe('Could not load your recent payments.');
  });

  it('hides a dismissed payment and saves it as dismissed', async () => {
    usePendingPaymentsStore.setState({
      payments: [
        { id: 'p1', amount: 5, merchant: 'A', card: null, source: 'apple_pay', paidAt: '' },
        { id: 'p2', amount: 6, merchant: 'B', card: null, source: 'apple_pay', paidAt: '' },
      ],
    });
    const chain = dbResult({ data: null, error: null });
    mockFrom.mockReturnValue(chain);

    await usePendingPaymentsStore.getState().dismiss('p1');

    expect(chain.update).toHaveBeenCalledWith({ status: 'dismissed' });
    expect(chain.eq).toHaveBeenCalledWith('id', 'p1');
    expect(usePendingPaymentsStore.getState().payments.map((p) => p.id)).toEqual(['p2']);
  });

  it('says "already" when the payment was decided somewhere else meanwhile', async () => {
    usePendingPaymentsStore.setState({
      payments: [
        { id: 'p1', amount: 5, merchant: 'A', card: null, source: 'apple_pay', paidAt: '' },
      ],
    });
    mockFrom.mockReturnValue(dbResult({ data: [], error: null }));
    await expect(usePendingPaymentsStore.getState().keepPersonal('p1')).resolves.toBe('already');
    expect(usePendingPaymentsStore.getState().payments).toEqual([]);
    mockFrom.mockReturnValue(dbResult({ data: [{ id: 'p2' }], error: null }));
    await expect(usePendingPaymentsStore.getState().dismiss('p2')).resolves.toBe('done');
  });

  it('reads one payment for the quick page: waiting, already decided or not found', async () => {
    mockFrom.mockReturnValue(
      dbResult({ data: { ...row('p1', '12', 'Wolt'), status: 'pending' }, error: null })
    );
    await expect(
      usePendingPaymentsStore.getState().fetchOne('house-1', 'p1')
    ).resolves.toMatchObject({
      kind: 'ready',
      payment: { id: 'p1', amount: 12, merchant: 'Wolt' },
    });
    mockFrom.mockReturnValue(
      dbResult({ data: { ...row('p1', '12', 'Wolt'), status: 'personal' }, error: null })
    );
    await expect(usePendingPaymentsStore.getState().fetchOne('house-1', 'p1')).resolves.toEqual({
      kind: 'already',
    });
    mockFrom.mockReturnValue(dbResult({ data: null, error: null }));
    await expect(usePendingPaymentsStore.getState().fetchOne('house-1', 'p1')).resolves.toEqual({
      kind: 'missing',
    });
    mockFrom.mockReturnValue(dbResult({ data: null, error: { message: 'offline' } }));
    await expect(usePendingPaymentsStore.getState().fetchOne('house-1', 'p1')).rejects.toBeTruthy();
  });

  it('"Just me" takes it off the list and saves it as personal', async () => {
    usePendingPaymentsStore.setState({
      payments: [
        { id: 'p1', amount: 5, merchant: 'A', card: null, source: 'apple_pay', paidAt: '' },
        { id: 'p2', amount: 6, merchant: 'B', card: null, source: 'apple_pay', paidAt: '' },
      ],
    });
    const chain = dbResult({ data: null, error: null });
    mockFrom.mockReturnValue(chain);

    await usePendingPaymentsStore.getState().keepPersonal('p2');

    expect(chain.update).toHaveBeenCalledWith({ status: 'personal' });
    expect(chain.eq).toHaveBeenCalledWith('id', 'p2');
    expect(chain.eq).toHaveBeenCalledWith('status', 'pending');
    expect(usePendingPaymentsStore.getState().payments.map((p) => p.id)).toEqual(['p1']);
  });

  it('takes a "just me" payment off again if a reload put it back meanwhile', async () => {
    usePendingPaymentsStore.setState({
      houseId: 'house-1',
      payments: [
        { id: 'p1', amount: 5, merchant: 'A', card: null, source: 'apple_pay', paidAt: '' },
      ],
    });
    const saving = dbResult({ data: null, error: null });
    (saving as { then: unknown }).then = (res: (v: unknown) => unknown): Promise<unknown> => {
      // A reload finishes while the save is on its way and still lists p1.
      usePendingPaymentsStore.setState({
        payments: [
          { id: 'p1', amount: 5, merchant: 'A', card: null, source: 'apple_pay', paidAt: '' },
        ],
      });
      return Promise.resolve({ data: null, error: null }).then(res);
    };
    mockFrom.mockReturnValue(saving);
    await usePendingPaymentsStore.getState().keepPersonal('p1');
    expect(usePendingPaymentsStore.getState().payments).toEqual([]);
  });

  it('brings a "just me" payment back when saving it fails', async () => {
    usePendingPaymentsStore.setState({
      payments: [
        { id: 'p1', amount: 5, merchant: 'A', card: null, source: 'apple_pay', paidAt: '' },
      ],
    });
    mockFrom.mockReturnValue(dbResult({ data: null, error: { message: 'nope' } }));
    await expect(usePendingPaymentsStore.getState().keepPersonal('p1')).rejects.toThrow(
      'Could not save that payment'
    );
    expect(usePendingPaymentsStore.getState().payments.map((p) => p.id)).toEqual(['p1']);
  });

  it('brings a payment back, in its place, when hiding it fails', async () => {
    usePendingPaymentsStore.setState({
      payments: [
        { id: 'p1', amount: 5, merchant: 'A', card: null, source: 'apple_pay', paidAt: '' },
        { id: 'p2', amount: 6, merchant: 'B', card: null, source: 'apple_pay', paidAt: '' },
      ],
    });
    // A reload brings in a new payment while the hide is still saving.
    const failing = dbResult({ data: null, error: { message: 'nope' } });
    (failing as { then: unknown }).then = (res: (v: unknown) => unknown): Promise<unknown> => {
      usePendingPaymentsStore.setState({
        payments: [
          ...usePendingPaymentsStore.getState().payments,
          { id: 'p3', amount: 7, merchant: 'C', card: null, source: 'apple_pay', paidAt: '' },
        ],
      });
      return Promise.resolve({ data: null, error: { message: 'nope' } }).then(res);
    };
    mockFrom.mockReturnValue(failing);

    await expect(usePendingPaymentsStore.getState().dismiss('p1')).rejects.toThrow(
      'Could not hide that payment'
    );
    expect(
      usePendingPaymentsStore
        .getState()
        .payments.map((p) => p.id)
        .sort()
    ).toEqual(['p1', 'p2', 'p3']);
  });

  const bill = {
    title: 'A',
    amount: 5,
    paid_by: 'lior',
    split_between: ['lior', 'dana'],
    split_amounts: null,
    split_type: 'equal' as const,
    category: 'Other',
    date: '2026-12-18',
  };
  const one = [
    { id: 'p1', amount: 5, merchant: 'A', card: null, source: 'apple_pay' as const, paidAt: '' },
  ];

  it('turns a payment into a bill in one database step and drops it from the list', async () => {
    usePendingPaymentsStore.setState({ houseId: 'house-1', payments: one });
    mockRpc.mockResolvedValueOnce({ data: [{ bill_id: 'b1', outcome: 'added' }], error: null });

    const result = await usePendingPaymentsStore.getState().addAsBill('p1', bill);

    expect(mockRpc).toHaveBeenCalledWith('add_pending_payment_as_bill', {
      p_payment_id: 'p1',
      p_bill: bill,
    });
    expect(result).toEqual({ outcome: 'added', billId: 'b1' });
    expect(usePendingPaymentsStore.getState().payments).toEqual([]);
  });

  it('says "already" when the payment was handled elsewhere', async () => {
    mockRpc.mockResolvedValueOnce({ data: [{ bill_id: null, outcome: 'already' }], error: null });
    expect(await usePendingPaymentsStore.getState().addAsBill('p1', bill)).toEqual({
      outcome: 'already',
    });
  });

  it('on an unclear failure, reloads from the database instead of guessing', async () => {
    usePendingPaymentsStore.setState({ houseId: 'house-1', payments: one });
    mockRpc.mockResolvedValueOnce({ data: null, error: { message: 'network lost' } });
    // The database says it did go through: the reload no longer lists it.
    mockFrom.mockReturnValue(dbResult({ data: [], error: null }));

    await expect(usePendingPaymentsStore.getState().addAsBill('p1', bill)).rejects.toThrow(
      'Could not add the bill'
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(mockFrom).toHaveBeenCalledWith('pending_payments');
    expect(usePendingPaymentsStore.getState().payments).toEqual([]);
  });

  it('a load that started before an add does not bring the added payment back', async () => {
    usePendingPaymentsStore.setState({ houseId: 'house-1', payments: one });
    let finish: (v: { data: unknown; error: null }) => void = () => {};
    const gate = new Promise<{ data: unknown; error: null }>((r) => {
      finish = r;
    });
    const slow = dbResult({ data: [], error: null });
    (slow as { then: unknown }).then = (res: (v: unknown) => unknown): Promise<unknown> =>
      gate.then(res);
    mockFrom.mockReturnValue(slow);
    const loading = usePendingPaymentsStore.getState().load('house-1');

    mockRpc.mockResolvedValueOnce({ data: [{ bill_id: 'b1', outcome: 'added' }], error: null });
    await usePendingPaymentsStore.getState().addAsBill('p1', bill);
    finish({ data: [row('p1', '5', 'A'), row('p2', '6', 'B')], error: null });
    await loading;

    expect(usePendingPaymentsStore.getState().payments.map((p) => p.id)).toEqual(['p2']);
    expect(usePendingPaymentsStore.getState().isLoading).toBe(false);
  });

  it('does not put a failed hide back after a sign-out or house switch', async () => {
    usePendingPaymentsStore.setState({ houseId: 'house-A', payments: one });
    const failing = dbResult({ data: null, error: { message: 'nope' } });
    (failing as { then: unknown }).then = (res: (v: unknown) => unknown): Promise<unknown> => {
      usePendingPaymentsStore.getState().reset(); // someone signs out meanwhile
      usePendingPaymentsStore.setState({ houseId: 'house-B', payments: [] });
      return Promise.resolve({ data: null, error: { message: 'nope' } }).then(res);
    };
    mockFrom.mockReturnValue(failing);

    await expect(usePendingPaymentsStore.getState().dismiss('p1')).rejects.toThrow();
    expect(usePendingPaymentsStore.getState().payments).toEqual([]);
  });

  it("never shows another house's payments, even if the new load fails", async () => {
    usePendingPaymentsStore.setState({
      houseId: 'house-A',
      payments: [
        { id: 'a1', amount: 5, merchant: 'A', card: null, source: 'apple_pay', paidAt: '' },
      ],
    });
    mockFrom.mockReturnValue(dbResult({ data: null, error: { message: 'down' } }));
    await usePendingPaymentsStore.getState().load('house-B');
    expect(usePendingPaymentsStore.getState().payments).toEqual([]);
    expect(usePendingPaymentsStore.getState().houseId).toBe('house-B');
  });

  it('reset clears everything and drops a load still running', async () => {
    let finish: (v: { data: unknown; error: null }) => void = () => {};
    const gate = new Promise<{ data: unknown; error: null }>((r) => {
      finish = r;
    });
    const slow = dbResult({ data: [], error: null });
    (slow as { then: unknown }).then = (res: (v: unknown) => unknown): Promise<unknown> =>
      gate.then(res);
    mockFrom.mockReturnValue(slow);
    const loading = usePendingPaymentsStore.getState().load('house-A');
    usePendingPaymentsStore.getState().reset();
    finish({ data: [row('a1', '5', 'A')], error: null });
    await loading;
    expect(usePendingPaymentsStore.getState().payments).toEqual([]);
    expect(usePendingPaymentsStore.getState().houseId).toBeNull();
  });
});
