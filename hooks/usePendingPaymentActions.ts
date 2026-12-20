import { useCallback } from 'react';
import { format } from 'date-fns';
import { useBillsStore } from '@stores/billsStore';
import { useSettingsStore } from '@stores/settingsStore';
import { notifyHousemates } from '@lib/notifyHousemates';
import { useAuthStore } from '@stores/authStore';
import { useHousematesStore } from '@stores/housematesStore';
import { useExpenseCategoriesStore } from '@stores/expenseCategoriesStore';
import {
  usePendingPaymentsStore,
  type DecideResult,
  type PendingPayment,
} from '@stores/pendingPaymentsStore';
import { useSettledPeriodGuard } from '@hooks/useSettledPeriodGuard';
import { defaultSplitOn, toMemberSpans } from '@utils/membership';
import { defaultExpenseCategory, guessExpenseCategory } from '@utils/expenseCategory';

/** added = bill made; cancelled = you said no; already = it was handled elsewhere (another tap or phone). */
export type AddPaymentResult = 'added' | 'cancelled' | 'already';

export interface PendingPaymentActions {
  /**
   * One tap: turns the payment into a normal house bill — paid by you, split
   * equally between everyone who lived in the house that day, category guessed
   * from the shop name. It can be edited afterwards like any bill.
   */
  addAsBill: (payment: PendingPayment) => Promise<AddPaymentResult>;
  dismiss: (payment: PendingPayment) => Promise<DecideResult>;
}

/** The calendar day of a payment, in the phone's local time (bills are dated that way). */
export function paymentDay(paidAt: string): string {
  const d = new Date(paidAt);
  return Number.isNaN(d.getTime()) ? format(new Date(), 'yyyy-MM-dd') : format(d, 'yyyy-MM-dd');
}

export function usePendingPaymentActions(): PendingPaymentActions {
  const loadBills = useBillsStore((s) => s.load);
  const convert = usePendingPaymentsStore((s) => s.addAsBill);
  const dismissPayment = usePendingPaymentsStore((s) => s.dismiss);
  const settledGuard = useSettledPeriodGuard();

  const addAsBill = useCallback(
    async (payment: PendingPayment): Promise<AddPaymentResult> => {
      const { houseId, profile } = useAuthStore.getState();
      const myId = profile?.id;
      if (!houseId || !myId) throw new Error('Could not add the bill. Please try again.');

      const { housemates, formerMembers, formerMembersLoaded, loadedHouseId } =
        useHousematesStore.getState();
      // The house list always includes you. If it doesn't, it didn't load, and
      // splitting now would charge you alone. If the moved-out list didn't
      // load, someone who lived here that day could be left out. Refuse rather
      // than guess, and never split on another house's list.
      if (
        loadedHouseId !== houseId ||
        !formerMembersLoaded ||
        !housemates.some((h) => h.id === myId)
      ) {
        throw new Error('Could not load your housemates. Please try again.');
      }
      const allIds = housemates.map((h) => h.id);
      const date = paymentDay(payment.paidAt);
      const splitBetween = defaultSplitOn(
        toMemberSpans(housemates, formerMembers),
        // Everyone who lived here that day counts, including people who moved out since.
        [...allIds, ...formerMembers.map((f) => f.id)],
        date
      );
      const categoryNames = useExpenseCategoriesStore.getState().categories.map((c) => c.name);
      const category =
        guessExpenseCategory(payment.merchant, categoryNames) ??
        defaultExpenseCategory(categoryNames);

      const check = await settledGuard.confirmChange(date);
      if (!check.proceed) return 'cancelled';

      // One all-or-nothing step in the database: the bill is made and the
      // payment marked added together, so it can never become two bills.
      let result: Awaited<ReturnType<typeof convert>>;
      try {
        result = await convert(payment.id, {
          title: payment.merchant,
          amount: payment.amount,
          paid_by: myId,
          split_between: splitBetween,
          split_amounts: null,
          split_type: 'equal',
          category,
          date,
        });
      } catch (err) {
        // The bill may have been saved even though the reply was lost: show Bills
        // as the database has it before telling the user.
        await loadBills(houseId).catch(() => undefined);
        throw err;
      }
      if (result.outcome === 'already') return 'already';

      await loadBills(houseId);
      if (check.settled) {
        settledGuard.notifyChange(payment.merchant);
      } else {
        notifyHousemates({
          houseId,
          excludeUserId: myId,
          copyKey: 'bill_added',
          copyParams: {
            billTitle: payment.merchant,
            money: `${useSettingsStore.getState().currency}${payment.amount.toFixed(2)}`,
          },
          data: { screen: 'bills' },
          notificationType: 'bill_added',
        });
      }
      return 'added';
    },
    [convert, loadBills, settledGuard]
  );

  const dismiss = useCallback(
    (payment: PendingPayment): Promise<DecideResult> => dismissPayment(payment.id),
    [dismissPayment]
  );

  return { addAsBill, dismiss };
}
