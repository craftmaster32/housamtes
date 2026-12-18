import { useCallback } from 'react';
import { format } from 'date-fns';
import { useBillsStore } from '@stores/billsStore';
import { useAuthStore } from '@stores/authStore';
import { useHousematesStore } from '@stores/housematesStore';
import { useExpenseCategoriesStore } from '@stores/expenseCategoriesStore';
import { usePendingPaymentsStore, type PendingPayment } from '@stores/pendingPaymentsStore';
import { useSettledPeriodGuard } from '@hooks/useSettledPeriodGuard';
import { defaultSplitOn, toMemberSpans } from '@utils/membership';
import { defaultExpenseCategory, guessExpenseCategory } from '@utils/expenseCategory';
import { captureError } from '@lib/errorTracking';

/** added = bill made; cancelled = you said no; already = it was handled elsewhere (another tap or phone). */
export type AddPaymentResult = 'added' | 'cancelled' | 'already';

export interface PendingPaymentActions {
  /**
   * One tap: turns the payment into a normal house bill — paid by you, split
   * equally between everyone who lived in the house that day, category guessed
   * from the shop name. It can be edited afterwards like any bill.
   */
  addAsBill: (payment: PendingPayment) => Promise<AddPaymentResult>;
  dismiss: (payment: PendingPayment) => Promise<void>;
}

/** The calendar day of a payment, in the phone's local time (bills are dated that way). */
export function paymentDay(paidAt: string): string {
  const d = new Date(paidAt);
  return Number.isNaN(d.getTime()) ? format(new Date(), 'yyyy-MM-dd') : format(d, 'yyyy-MM-dd');
}

export function usePendingPaymentActions(): PendingPaymentActions {
  const addBill = useBillsStore((s) => s.addBill);
  const claim = usePendingPaymentsStore((s) => s.claim);
  const release = usePendingPaymentsStore((s) => s.release);
  const dismissPayment = usePendingPaymentsStore((s) => s.dismiss);
  const settledGuard = useSettledPeriodGuard();

  const addAsBill = useCallback(
    async (payment: PendingPayment): Promise<AddPaymentResult> => {
      const { houseId, profile } = useAuthStore.getState();
      const myId = profile?.id;
      if (!houseId || !myId) throw new Error('Could not add the bill. Please try again.');

      const { housemates, formerMembers } = useHousematesStore.getState();
      const allIds = housemates.map((h) => h.id);
      const date = paymentDay(payment.paidAt);
      const splitBetween = defaultSplitOn(
        toMemberSpans(housemates, formerMembers),
        allIds.length > 0 ? allIds : [myId],
        date
      );
      const categoryNames = useExpenseCategoriesStore.getState().categories.map((c) => c.name);
      const category =
        guessExpenseCategory(payment.merchant, categoryNames) ??
        defaultExpenseCategory(categoryNames);

      const check = await settledGuard.confirmChange(date);
      if (!check.proceed) return 'cancelled';

      // Reserve the payment first, so it can only ever become one bill — even
      // if the network drops right after the bill is saved.
      if (!(await claim(payment.id))) return 'already';

      try {
        await addBill(
          {
            title: payment.merchant,
            amount: payment.amount,
            paidBy: myId,
            splitBetween,
            splitAmounts: null,
            splitType: 'equal',
            category,
            date,
          },
          houseId,
          { skipNotify: check.settled }
        );
      } catch (err) {
        captureError(err, { context: 'pending-payment-add', houseId, userId: myId });
        // No bill was made: put the payment back so it can be added again.
        await release(payment.id);
        throw err instanceof Error ? err : new Error('Could not add the bill. Please try again.');
      }
      if (check.settled) settledGuard.notifyChange(payment.merchant);
      return 'added';
    },
    [addBill, claim, release, settledGuard]
  );

  const dismiss = useCallback(
    (payment: PendingPayment): Promise<void> => dismissPayment(payment.id),
    [dismissPayment]
  );

  return { addAsBill, dismiss };
}
