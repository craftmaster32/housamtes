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
  /** Hide a payment for good (it wasn't a house expense). */
  dismiss: (id: string) => Promise<void>;
  /**
   * Reserve a payment before turning it into a bill: marks it `added` only if it
   * is still pending, so a second tap (or a second phone) can never bill it twice.
   * Resolves false when it was already handled.
   */
  claim: (id: string) => Promise<boolean>;
  /** Undo a claim when the bill could not be saved, so the payment shows again. */
  release: (id: string) => Promise<void>;
}

let _loadSeq = 0;

function byNewest(a: PendingPayment, b: PendingPayment): number {
  return b.paidAt.localeCompare(a.paidAt);
}

export const usePendingPaymentsStore = create<PendingPaymentsStore>()(
  devtools(
    (set, get) => ({
      payments: [],
      houseId: null,
      isLoading: false,
      error: null,
      clearError: (): void => set({ error: null }),
      reset: (): void => {
        ++_loadSeq; // drop any load still in flight
        set({ payments: [], houseId: null, isLoading: false, error: null });
      },
      load: async (houseId: string): Promise<void> => {
        const seq = ++_loadSeq;
        // Never show rows from another house while (or if) this load runs.
        if (get().houseId !== houseId) set({ payments: [], houseId });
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
            payments: ((data ?? []) as PendingPaymentRow[]).map(rowToPayment),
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
      dismiss: async (id: string): Promise<void> => {
        const removed = get().payments.find((p) => p.id === id);
        set({ payments: get().payments.filter((p) => p.id !== id) });
        const { error } = await supabase
          .from('pending_payments')
          .update({ status: 'dismissed' })
          .eq('id', id)
          .eq('status', 'pending');
        if (error) {
          captureError(error, { store: 'pendingPayments', context: 'dismiss' });
          // Put it back (into the list as it is now) so nothing silently disappears.
          const current = get().payments;
          if (removed && !current.some((p) => p.id === id)) {
            set({ payments: [...current, removed].sort(byNewest) });
          }
          set({ error: 'Could not hide that payment. Please try again.' });
          throw new Error('Could not hide that payment. Please try again.');
        }
      },
      claim: async (id: string): Promise<boolean> => {
        const { data, error } = await supabase
          .from('pending_payments')
          .update({ status: 'added' })
          .eq('id', id)
          .eq('status', 'pending')
          .select('id');
        if (error) {
          captureError(error, { store: 'pendingPayments', context: 'claim' });
          throw new Error('Could not add the bill. Please try again.');
        }
        // Either way it no longer waits: we hold it now, or it was already handled.
        set({ payments: get().payments.filter((p) => p.id !== id) });
        return ((data ?? []) as unknown[]).length > 0;
      },
      release: async (id: string): Promise<void> => {
        for (let attempt = 0; attempt < 2; attempt++) {
          const { error } = await supabase
            .from('pending_payments')
            .update({ status: 'pending' })
            .eq('id', id)
            .eq('status', 'added');
          if (!error) {
            const { houseId } = get();
            if (houseId) await get().load(houseId);
            return;
          }
          if (attempt === 1) captureError(error, { store: 'pendingPayments', context: 'release' });
        }
      },
    }),
    { name: 'pending-payments-store' }
  )
);
