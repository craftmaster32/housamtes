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
  isLoading: boolean;
  error: string | null;
  clearError: () => void;
  load: (houseId: string) => Promise<void>;
  /** Hide a payment for good (it wasn't a house expense). */
  dismiss: (id: string) => Promise<void>;
  /** Mark a payment as turned into a bill, so it stops showing. */
  markAdded: (id: string) => Promise<void>;
}

let _loadSeq = 0;

async function setStatus(id: string, status: 'added' | 'dismissed'): Promise<void> {
  const { error } = await supabase
    .from('pending_payments')
    .update({ status })
    .eq('id', id)
    .eq('status', 'pending');
  if (error) throw error;
}

export const usePendingPaymentsStore = create<PendingPaymentsStore>()(
  devtools(
    (set, get) => ({
      payments: [],
      isLoading: false,
      error: null,
      clearError: (): void => set({ error: null }),
      load: async (houseId: string): Promise<void> => {
        const seq = ++_loadSeq;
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
        const before = get().payments;
        set({ payments: before.filter((p) => p.id !== id) });
        try {
          await setStatus(id, 'dismissed');
        } catch (err) {
          captureError(err, { store: 'pendingPayments', context: 'dismiss' });
          // Put it back where it was so nothing silently disappears.
          set({
            payments: before.filter(
              (p) => p.id === id || get().payments.some((q) => q.id === p.id)
            ),
            error: 'Could not hide that payment. Please try again.',
          });
          throw new Error('Could not hide that payment. Please try again.');
        }
      },
      markAdded: async (id: string): Promise<void> => {
        set({ payments: get().payments.filter((p) => p.id !== id) });
        // The bill already exists, so never bring the payment back (that would
        // invite adding it twice). Try twice before giving up quietly.
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await setStatus(id, 'added');
            return;
          } catch (err) {
            if (attempt === 1) {
              captureError(err, { store: 'pendingPayments', context: 'mark-added' });
            }
          }
        }
      },
    }),
    { name: 'pending-payments-store' }
  )
);
