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
  usePendingPaymentsStore.setState({ payments: [], isLoading: false, error: null });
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
    mockFrom.mockReturnValue(dbResult({ data: null, error: { message: 'nope' } }));

    await expect(usePendingPaymentsStore.getState().dismiss('p1')).rejects.toThrow(
      'Could not hide that payment'
    );
    expect(usePendingPaymentsStore.getState().payments.map((p) => p.id)).toEqual(['p1', 'p2']);
  });

  it('marks an added payment and never brings it back, even if saving that fails', async () => {
    usePendingPaymentsStore.setState({
      payments: [
        { id: 'p1', amount: 5, merchant: 'A', card: null, source: 'apple_pay', paidAt: '' },
      ],
    });
    const failing = dbResult({ data: null, error: { message: 'nope' } });
    mockFrom.mockReturnValue(failing);

    await usePendingPaymentsStore.getState().markAdded('p1');

    expect(failing.update).toHaveBeenCalledWith({ status: 'added' });
    expect(mockFrom).toHaveBeenCalledTimes(2); // tried twice
    expect(usePendingPaymentsStore.getState().payments).toEqual([]);
  });
});
