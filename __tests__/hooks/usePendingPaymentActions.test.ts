/**
 * usePendingPaymentActions — one tap turns a phone payment into a house bill:
 * paid by me, split equally between everyone in the house that day, category
 * guessed from the shop name, done as one all-or-nothing database step. A
 * settled month is asked about first.
 */
import { act, renderHook } from '@testing-library/react-native';

const mockLoadBills = jest.fn(() => Promise.resolve());
const mockNotify = jest.fn();
const mockConvert = jest.fn(
  (): Promise<{ outcome: string; billId?: string }> =>
    Promise.resolve({ outcome: 'added', billId: 'b1' })
);
const mockDismiss = jest.fn(() => Promise.resolve());
const mockConfirm = jest.fn(() => Promise.resolve({ proceed: true, settled: false }));
const mockNotifyChange = jest.fn();

jest.mock('@stores/billsStore', () => ({
  useBillsStore: (sel: (s: unknown) => unknown): unknown => sel({ load: mockLoadBills }),
}));
jest.mock('@stores/pendingPaymentsStore', () => ({
  usePendingPaymentsStore: (sel: (s: unknown) => unknown): unknown =>
    sel({ addAsBill: mockConvert, dismiss: mockDismiss }),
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
let mockRosterEmpty = false;
let mockFormerLoaded = true;
let mockLoadedHouse = 'h1';
jest.mock('@stores/housematesStore', () => ({
  useHousematesStore: {
    getState: (): unknown => ({
      formerMembersLoaded: mockFormerLoaded,
      loadedHouseId: mockLoadedHouse,
      housemates: mockRosterEmpty
        ? []
        : [
            { id: 'lior', joinedAt: '2026-01-01T00:00:00Z' },
            { id: 'dana', joinedAt: '2026-01-01T00:00:00Z' },
            { id: 'noa', joinedAt: '2026-12-25T00:00:00Z' }, // joins after the payment
          ],
      formerMembers: [
        { id: 'tom', leftAt: '2026-12-20T00:00:00Z' }, // moved out after the payment
        { id: 'old', leftAt: '2026-06-01T00:00:00Z' }, // long gone
      ],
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
jest.mock('@stores/settingsStore', () => ({
  useSettingsStore: { getState: (): unknown => ({ currency: '₪' }) },
}));
jest.mock('@lib/notifyHousemates', () => ({
  notifyHousemates: (...a: unknown[]): unknown => mockNotify(...a),
}));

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
  mockRosterEmpty = false;
  mockFormerLoaded = true;
  mockLoadedHouse = 'h1';
});

describe('usePendingPaymentActions', () => {
  it('adds the payment as an equal-split bill paid by me, in one step', async () => {
    const { result } = renderHook(() => usePendingPaymentActions());
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.addAsBill(payment);
    });

    expect(outcome).toBe('added');
    expect(mockConvert).toHaveBeenCalledWith('p1', {
      title: 'Shufersal',
      amount: 42.5,
      paid_by: 'lior',
      split_between: ['lior', 'dana', 'tom'],
      split_amounts: null,
      split_type: 'equal',
      category: 'Groceries',
      date: paymentDay(payment.paidAt),
    });
    expect(mockLoadBills).toHaveBeenCalledWith('h1');
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({ houseId: 'h1', excludeUserId: 'lior', copyKey: 'bill_added' })
    );
  });

  it('makes no second bill when the payment was already handled', async () => {
    mockConvert.mockResolvedValueOnce({ outcome: 'already' });
    const { result } = renderHook(() => usePendingPaymentActions());
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.addAsBill(payment);
    });
    expect(outcome).toBe('already');
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('adds nothing when the user cancels the settled-month question', async () => {
    mockConfirm.mockResolvedValueOnce({ proceed: false, settled: true });
    const { result } = renderHook(() => usePendingPaymentActions());
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.addAsBill(payment);
    });
    expect(outcome).toBe('cancelled');
    expect(mockConvert).not.toHaveBeenCalled();
  });

  it('passes a failure on so the user is told', async () => {
    mockConvert.mockRejectedValueOnce(new Error('Could not add the bill. Please try again.'));
    const { result } = renderHook(() => usePendingPaymentActions());
    await act(async () => {
      await expect(result.current.addAsBill(payment)).rejects.toThrow('Could not add the bill');
    });
    expect(mockNotify).not.toHaveBeenCalled();
    // The bill may exist even though the reply was lost: Bills is reloaded.
    expect(mockLoadBills).toHaveBeenCalledWith('h1');
  });

  it('sends one "settled period changed" message for a settled month', async () => {
    mockConfirm.mockResolvedValueOnce({ proceed: true, settled: true });
    const { result } = renderHook(() => usePendingPaymentActions());
    await act(async () => {
      await result.current.addAsBill(payment);
    });
    expect(mockNotifyChange).toHaveBeenCalledWith('Shufersal');
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('dismiss hides the payment', async () => {
    const { result } = renderHook(() => usePendingPaymentActions());
    await act(async () => {
      await result.current.dismiss(payment);
    });
    expect(mockDismiss).toHaveBeenCalledWith('p1');
  });

  it('refuses Shared when the housemates did not load, instead of charging you alone', async () => {
    mockRosterEmpty = true;
    const { result } = renderHook(() => usePendingPaymentActions());
    await expect(result.current.addAsBill(payment)).rejects.toThrow(
      'Could not load your housemates'
    );
    expect(mockConvert).not.toHaveBeenCalled();
  });

  it('refuses Shared when the moved-out list did not load, so nobody is left out', async () => {
    mockFormerLoaded = false;
    const { result } = renderHook(() => usePendingPaymentActions());
    await expect(result.current.addAsBill(payment)).rejects.toThrow(
      'Could not load your housemates'
    );
    expect(mockConvert).not.toHaveBeenCalled();
  });

  it('refuses Shared when the housemates were loaded for another house', async () => {
    mockLoadedHouse = 'other-house';
    const { result } = renderHook(() => usePendingPaymentActions());
    await expect(result.current.addAsBill(payment)).rejects.toThrow(
      'Could not load your housemates'
    );
    expect(mockConvert).not.toHaveBeenCalled();
  });
});
