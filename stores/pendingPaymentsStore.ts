import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import { supabase } from '@lib/supabase';
import { captureError } from '@lib/errorTracking';

/**
 * Apple Pay / Google Pay payments the phone reported (via the payment-capture
 * Edge Function) that are waiting for the user to add them as a bill or dismiss
 * them. Private to the user who paid — housemates never see these.
 */
export interface PendingPayment {
  id: string;
  amount: number;
  merchant: string;
  card: string | null;
  source: 'apple_pay' | 'google_pay' | 'other';
  paidAt: string;
}

interface PendingPaymentRow {
  id: string;
  amount: number | string;
  merchant: string;
  card: string | null;
  source: string;
  paid_at: string;
}

function rowToPayment(r: PendingPaymentRow): PendingPayment {
  const source =
    r.source === 'google_pay' || r.source === 'other' ? r.source : ('apple_pay' as const);
  return {
    id: r.id,
    amount: Number(r.amount),
    merchant: r.merchant,
    card: r.card ?? null,
    source,
    paidAt: r.paid_at,
  };
}

interface PendingPaymentsStore {
  payments: PendingPayment[];
  /** The house the current `payments` belong to (null = none loaded). */
  houseId: string | null;
  isLoading: boolean;
  error: string | null;
  clearError: () => void;
  load: (houseId: string) => Promise<void>;
  /** Forget everything (sign-out, house switch) so nobody sees another person's payments. */
  reset: () => void;
  /** One payment by id, for the quick page. Throws when it cannot be read. */
  fetchOne: (houseId: string, id: string) => Promise<FetchOneResult>;
  /**
   * Hide a payment for good (it isn't an expense to track). 'already' when it
   * was no longer waiting (decided on another screen or phone).
   */
  dismiss: (id: string) => Promise<DecideResult>;
  /** "Just me": keep it private; it counts only in your own spending. */
  keepPersonal: (id: string) => Promise<DecideResult>;
  /**
   * Turn a payment into a bill in one all-or-nothing database step. Resolves
   * 'added' (with the new bill id) or 'already' when it was handled elsewhere
   * (another tap or phone). Throws when it could not be done; the payment then
   * stays as it was in the database, and the list is reloaded to show it.
   */
  addAsBill: (id: string, bill: NewBillFields) => Promise<ConvertResult>;
}

/** The bill's own fields; the house and the amount's owner come from the payment. */
export interface NewBillFields {
  title: string;
  amount: number;
  paid_by: string;
  split_between: string[];
  split_amounts: Record<string, number> | null;
  split_type: 'equal' | 'custom' | 'percentage';
  category: string;
  date: string;
}

export type ConvertResult = { outcome: 'added'; billId: string } | { outcome: 'already' };
/** What hiding or keeping a payment did: 'already' means it was no longer waiting. */
export type DecideResult = 'done' | 'already';
export type FetchOneResult =
  | { kind: 'ready'; payment: PendingPayment }
  | { kind: 'already' }
  | { kind: 'missing' };

let _loadSeq = 0;
// Bumped whenever the list starts belonging to someone/somewhere else (reset,
// house switch). Late results from before the bump must not touch the list.
let _scope = 0;
// Payments added or hidden in this scope. A load that started earlier may still
// list them as pending, so they are filtered out of every load result.
const _handled = new Set<string>();

function byNewest(a: PendingPayment, b: PendingPayment): number {
  return b.paidAt.localeCompare(a.paidAt);
}

export const usePendingPaymentsStore = create<PendingPaymentsStore>()(
  devtools(
    (set, get) => {
      /**
       * Takes a waiting payment off the list and saves what it is. If saving
       * fails, it goes back on the list (unless the list now belongs to someone
       * or somewhere else) so nothing silently disappears.
       */
      const decide = async (
        id: string,
        status: 'dismissed' | 'personal',
        failMessage: string
      ): Promise<DecideResult> => {
        const scope = _scope;
        const removed = get().payments.find((p) => p.id === id);
        set({ payments: get().payments.filter((p) => p.id !== id) });
        const { data, error } = await supabase
          .from('pending_payments')
          .update({ status })
          .eq('id', id)
          .eq('status', 'pending')
          .select('id');
        if (error) {
          captureError(error, { store: 'pendingPayments', context: status });
          if (scope !== _scope) throw new Error(failMessage);
          const current = get().payments;
          if (removed && !_handled.has(id) && !current.some((p) => p.id === id)) {
            set({ payments: [...current, removed].sort(byNewest) });
          }
          set({ error: failMessage });
          throw new Error(failMessage);
        }
        if (scope === _scope) {
          _handled.add(id);
          // A load that finished meanwhile may have put it back: take it off again.
          set({ payments: get().payments.filter((p) => p.id !== id) });
        }
        // No row changed: it was already added, saved or ignored somewhere else.
        return Array.isArray(data) && data.length === 0 ? 'already' : 'done';
      };

      return {
        payments: [],
        houseId: null,
        isLoading: false,
        error: null,
        clearError: (): void => set({ error: null }),
        reset: (): void => {
          ++_loadSeq; // drop any load still in flight
          ++_scope;
          _handled.clear();
          set({ payments: [], houseId: null, isLoading: false, error: null });
        },
        load: async (houseId: string): Promise<void> => {
          const seq = ++_loadSeq;
          // Never show rows from another house while (or if) this load runs.
          if (get().houseId !== houseId) {
            ++_scope;
            _handled.clear();
            set({ payments: [], houseId });
          }
          set({ isLoading: true });
          try {
            const { data, error } = await supabase
              .from('pending_payments')
              .select('id, amount, merchant, card, source, paid_at')
              .eq('house_id', houseId)
              .eq('status', 'pending')
              .order('paid_at', { ascending: false })
              .limit(50);
            if (error) throw error;
            if (seq !== _loadSeq) return;
            set({
              payments: ((data ?? []) as PendingPaymentRow[])
                .map(rowToPayment)
                .filter((p) => !_handled.has(p.id)),
              houseId,
              isLoading: false,
              error: null,
            });
          } catch (err) {
            captureError(err, { store: 'pendingPayments', houseId });
            if (seq !== _loadSeq) return;
            set({ isLoading: false, error: 'Could not load your recent payments.' });
          }
        },
        fetchOne: async (houseId: string, id: string): Promise<FetchOneResult> => {
          const { data, error } = await supabase
            .from('pending_payments')
            .select('id, amount, merchant, card, source, paid_at, status')
            .eq('id', id)
            .eq('house_id', houseId)
            .maybeSingle();
          if (error) throw error;
          const row = data as (PendingPaymentRow & { status: string }) | null;
          if (!row) return { kind: 'missing' };
          if (row.status !== 'pending') return { kind: 'already' };
          return { kind: 'ready', payment: rowToPayment(row) };
        },
        dismiss: (id: string): Promise<DecideResult> =>
          decide(id, 'dismissed', 'Could not hide that payment. Please try again.'),
        keepPersonal: (id: string): Promise<DecideResult> =>
          decide(id, 'personal', 'Could not save that payment. Please try again.'),
        addAsBill: async (id: string, bill: NewBillFields): Promise<ConvertResult> => {
          const scope = _scope;
          const { data, error } = await supabase.rpc('add_pending_payment_as_bill', {
            p_payment_id: id,
            p_bill: bill,
          });
          const row = ((data ?? []) as Array<{ bill_id: string | null; outcome: string }>)[0];
          if (error || !row) {
            captureError(error ?? new Error('empty result'), {
              store: 'pendingPayments',
              context: 'add-as-bill',
            });
            // We can't tell whether it went through: show the list as the database has it.
            const { houseId } = get();
            if (houseId && scope === _scope) void get().load(houseId);
            throw new Error('Could not add the bill. Please try again.');
          }
          if (scope === _scope) {
            _handled.add(id);
            set({ payments: get().payments.filter((p) => p.id !== id) });
          }
          if (row.outcome === 'added' && row.bill_id)
            return { outcome: 'added', billId: row.bill_id };
          return { outcome: 'already' };
        },
      };
    },
    { name: 'pending-payments-store' }
  )
);
