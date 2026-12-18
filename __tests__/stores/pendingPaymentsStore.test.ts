/**
 * QA — pendingPaymentsStore
 *
 * Phone payments (Apple Pay / Google Pay) waiting to be added as bills:
 * loading only the pending ones, hiding one (and bringing it back if the save
 * fails), and marking one as added.
 */
const mockFrom = jest.fn();

jest.mock('@lib/supabase', () => ({
  supabase: { from: (...a: unknown[]): unknown => mockFrom(...a) },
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

  it('claims a payment once: a second claim finds it already handled', async () => {
    usePendingPaymentsStore.setState({
      payments: [
        { id: 'p1', amount: 5, merchant: 'A', card: null, source: 'apple_pay', paidAt: '' },
      ],
    });
    const first = dbResult({ data: [{ id: 'p1' }], error: null });
    mockFrom.mockReturnValueOnce(first);
    expect(await usePendingPaymentsStore.getState().claim('p1')).toBe(true);
    expect(first.update).toHaveBeenCalledWith({ status: 'added' });
    expect(first.eq).toHaveBeenCalledWith('status', 'pending');
    expect(usePendingPaymentsStore.getState().payments).toEqual([]);

    mockFrom.mockReturnValueOnce(dbResult({ data: [], error: null }));
    expect(await usePendingPaymentsStore.getState().claim('p1')).toBe(false);
  });

  it('reports a failed claim so no bill is made', async () => {
    mockFrom.mockReturnValue(dbResult({ data: null, error: { message: 'offline' } }));
    await expect(usePendingPaymentsStore.getState().claim('p1')).rejects.toThrow(
      'Could not add the bill'
    );
  });

  it('release puts a claimed payment back to pending and reloads', async () => {
    usePendingPaymentsStore.setState({ houseId: 'house-1' });
    const releaseChain = dbResult({ data: null, error: null });
    mockFrom
      .mockReturnValueOnce(releaseChain)
      .mockReturnValueOnce(dbResult({ data: [row('p1', '5', 'A')], error: null }));
    await usePendingPaymentsStore.getState().release('p1');
    expect(releaseChain.update).toHaveBeenCalledWith({ status: 'pending' });
    expect(releaseChain.eq).toHaveBeenCalledWith('status', 'added');
    expect(usePendingPaymentsStore.getState().payments.map((p) => p.id)).toEqual(['p1']);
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
