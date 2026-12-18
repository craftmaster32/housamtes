/**
 * usePendingPaymentActions — one tap turns a phone payment into a house bill:
 * paid by me, split equally between everyone in the house that day, category
 * guessed from the shop name. A settled month is asked about first.
 */
import { act, renderHook } from '@testing-library/react-native';

const mockAddBill = jest.fn(() => Promise.resolve());
const mockMarkAdded = jest.fn(() => Promise.resolve());
const mockDismiss = jest.fn(() => Promise.resolve());
const mockConfirm = jest.fn(() => Promise.resolve({ proceed: true, settled: false }));
const mockNotifyChange = jest.fn();

jest.mock('@stores/billsStore', () => ({
  useBillsStore: (sel: (s: unknown) => unknown): unknown => sel({ addBill: mockAddBill }),
}));
jest.mock('@stores/pendingPaymentsStore', () => ({
  usePendingPaymentsStore: (sel: (s: unknown) => unknown): unknown =>
    sel({ markAdded: mockMarkAdded, dismiss: mockDismiss }),
}));
jest.mock('@hooks/useSettledPeriodGuard', () => ({
  useSettledPeriodGuard: (): unknown => ({
    confirmChange: mockConfirm,
    notifyChange: mockNotifyChange,
  }),
}));
jest.mock('@stores/authStore', () => ({
  useAuthStore: { getState: (): unknown => ({ houseId: 'h1', profile: { id: 'lior' } }) },
}));
jest.mock('@stores/housematesStore', () => ({
  useHousematesStore: {
    getState: (): unknown => ({
      housemates: [
        { id: 'lior', joinedAt: '2026-01-01T00:00:00Z' },
        { id: 'dana', joinedAt: '2026-01-01T00:00:00Z' },
        { id: 'noa', joinedAt: '2026-12-25T00:00:00Z' }, // joins after the payment
      ],
      formerMembers: [],
    }),
  },
}));
jest.mock('@stores/expenseCategoriesStore', () => ({
  useExpenseCategoriesStore: {
    getState: (): unknown => ({
      categories: [{ name: 'Groceries' }, { name: 'Other' }],
    }),
  },
}));
jest.mock('@lib/errorTracking', () => ({ captureError: jest.fn() }));

import { usePendingPaymentActions, paymentDay } from '@hooks/usePendingPaymentActions';
import type { PendingPayment } from '@stores/pendingPaymentsStore';

const payment: PendingPayment = {
  id: 'p1',
  amount: 42.5,
  merchant: 'Shufersal',
  card: 'Visa',
  source: 'apple_pay',
  paidAt: '2026-12-18T10:00:00Z',
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('usePendingPaymentActions', () => {
  it('adds the payment as an equal-split bill paid by me, then marks it added', async () => {
    const { result } = renderHook(() => usePendingPaymentActions());
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.addAsBill(payment);
    });

    expect(outcome).toBe('added');
    expect(mockAddBill).toHaveBeenCalledWith(
      {
        title: 'Shufersal',
        amount: 42.5,
        paidBy: 'lior',
        splitBetween: ['lior', 'dana'],
        splitAmounts: null,
        splitType: 'equal',
        category: 'Groceries',
        date: paymentDay(payment.paidAt),
      },
      'h1',
      { skipNotify: false }
    );
    expect(mockMarkAdded).toHaveBeenCalledWith('p1');
  });

  it('adds nothing when the user cancels the settled-month question', async () => {
    mockConfirm.mockResolvedValueOnce({ proceed: false, settled: true });
    const { result } = renderHook(() => usePendingPaymentActions());
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.addAsBill(payment);
    });
    expect(outcome).toBe('cancelled');
    expect(mockAddBill).not.toHaveBeenCalled();
    expect(mockMarkAdded).not.toHaveBeenCalled();
  });

  it('keeps the payment waiting when the bill could not be saved', async () => {
    mockAddBill.mockRejectedValueOnce(new Error('Could not save the bill. Please try again.'));
    const { result } = renderHook(() => usePendingPaymentActions());
    await act(async () => {
      await expect(result.current.addAsBill(payment)).rejects.toThrow('Could not save the bill');
    });
    expect(mockMarkAdded).not.toHaveBeenCalled();
  });

  it('sends one "settled period changed" message for a settled month', async () => {
    mockConfirm.mockResolvedValueOnce({ proceed: true, settled: true });
    const { result } = renderHook(() => usePendingPaymentActions());
    await act(async () => {
      await result.current.addAsBill(payment);
    });
    expect(mockAddBill).toHaveBeenCalledWith(expect.anything(), 'h1', { skipNotify: true });
    expect(mockNotifyChange).toHaveBeenCalledWith('Shufersal');
  });

  it('dismiss hides the payment', async () => {
    const { result } = renderHook(() => usePendingPaymentActions());
    await act(async () => {
      await result.current.dismiss(payment);
    });
    expect(mockDismiss).toHaveBeenCalledWith('p1');
  });
});
