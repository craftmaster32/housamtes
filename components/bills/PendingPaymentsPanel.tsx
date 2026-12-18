import { useCallback, useEffect, useMemo, useState } from 'react';
import { AppState, View, StyleSheet } from 'react-native';
import { Text } from 'react-native-paper';
import { useFocusEffect } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '@stores/authStore';
import { useSettingsStore } from '@stores/settingsStore';
import { usePendingPaymentsStore, type PendingPayment } from '@stores/pendingPaymentsStore';
import { usePendingPaymentActions } from '@hooks/usePendingPaymentActions';
import { Alert } from '@lib/alert';
import { useThemedColors, type ColorTokens } from '@constants/colors';
import { formatFull } from '@constants/currencies';
import { Button } from '@components/ui';
import { sizes } from '@constants/sizes';
import { font } from '@constants/typography';
import { mf, ms } from '@utils/responsive';

interface PaymentRowProps {
  payment: PendingPayment;
  money: string;
  busy: boolean;
  disabled: boolean;
  onAdd: (payment: PendingPayment) => void;
  onPersonal: (payment: PendingPayment) => void;
  onDismiss: (payment: PendingPayment) => void;
  styles: ReturnType<typeof makeStyles>;
}

function PaymentRow({
  payment,
  money,
  busy,
  disabled,
  onAdd,
  onPersonal,
  onDismiss,
  styles,
}: PaymentRowProps): React.JSX.Element {
  const { t } = useTranslation();
  const handleAdd = useCallback((): void => onAdd(payment), [onAdd, payment]);
  const handlePersonal = useCallback((): void => onPersonal(payment), [onPersonal, payment]);
  const handleDismiss = useCallback((): void => onDismiss(payment), [onDismiss, payment]);
  return (
    <View style={styles.row}>
      <View style={styles.rowText}>
        <Text style={styles.merchant} numberOfLines={1}>
          {payment.merchant}
        </Text>
        <Text style={styles.money}>{money}</Text>
      </View>
      <View style={styles.rowActions}>
        <Button
          size="sm"
          variant="ghost"
          onPress={handleDismiss}
          disabled={disabled}
          accessibilityLabel={t('pending_payments.dismiss_label', {
            merchant: payment.merchant,
          })}
        >
          {t('pending_payments.dismiss')}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onPress={handlePersonal}
          disabled={disabled}
          accessibilityLabel={t('pending_payments.personal_label', {
            merchant: payment.merchant,
            money,
          })}
        >
          {t('pending_payments.personal')}
        </Button>
        <Button
          size="sm"
          icon="add"
          onPress={handleAdd}
          loading={busy}
          disabled={disabled}
          accessibilityLabel={t('pending_payments.add_label', {
            merchant: payment.merchant,
            money,
          })}
        >
          {t('pending_payments.add')}
        </Button>
      </View>
    </View>
  );
}

/**
 * Shows Apple Pay / Google Pay payments the phone reported that you haven't
 * decided on yet. Shared adds it as a house bill (paid by you, split equally);
 * Just me keeps it in your own spending only; Ignore hides it. Shows nothing
 * when there are none. Only you see these.
 */
export function PendingPaymentsPanel(): React.JSX.Element | null {
  const { t } = useTranslation();
  const C = useThemedColors();
  const styles = useMemo(() => makeStyles(C), [C]);
  const houseId = useAuthStore((s) => s.houseId);
  const currencyCode = useSettingsStore((s) => s.currencyCode);
  const storePayments = usePendingPaymentsStore((s) => s.payments);
  const loadedFor = usePendingPaymentsStore((s) => s.houseId);
  // Only ever show payments loaded for the house you're in now.
  const payments = loadedFor && loadedFor === houseId ? storePayments : [];
  const load = usePendingPaymentsStore((s) => s.load);
  const { addAsBill, dismiss } = usePendingPaymentActions();
  const keepPersonal = usePendingPaymentsStore((s) => s.keepPersonal);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Refresh every time the Bills page comes into view (e.g. after tapping the
  // "You just paid" notification).
  useFocusEffect(
    useCallback(() => {
      if (houseId) load(houseId);
    }, [houseId, load])
  );
  // Also refresh when the app comes back to the front (a payment may have
  // arrived while it was in the background).
  useEffect((): (() => void) => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && houseId) load(houseId);
    });
    return (): void => sub.remove();
  }, [houseId, load]);

  const handleAdd = useCallback(
    async (payment: PendingPayment): Promise<void> => {
      setBusyId(payment.id);
      try {
        await addAsBill(payment);
      } catch {
        Alert.alert(t('common.error'), t('pending_payments.add_error'));
      } finally {
        setBusyId(null);
      }
    },
    [addAsBill, t]
  );

  const handlePersonal = useCallback(
    async (payment: PendingPayment): Promise<void> => {
      try {
        await keepPersonal(payment.id);
      } catch {
        Alert.alert(t('common.error'), t('pending_payments.personal_error'));
      }
    },
    [keepPersonal, t]
  );

  const handleDismiss = useCallback(
    async (payment: PendingPayment): Promise<void> => {
      try {
        await dismiss(payment);
      } catch {
        Alert.alert(t('common.error'), t('pending_payments.dismiss_error'));
      }
    },
    [dismiss, t]
  );

  if (payments.length === 0) return null;

  return (
    <View style={styles.card} accessibilityRole="summary">
      <View style={styles.header}>
        <Ionicons name="card-outline" size={20} color={C.primary} />
        <Text style={styles.title} accessibilityRole="header">
          {t('pending_payments.title', { count: payments.length })}
        </Text>
      </View>
      <Text style={styles.hint}>{t('pending_payments.hint')}</Text>
      {payments.map((p) => (
        <PaymentRow
          key={p.id}
          payment={p}
          money={formatFull(p.amount, currencyCode)}
          busy={busyId === p.id}
          disabled={busyId !== null}
          onAdd={handleAdd}
          onPersonal={handlePersonal}
          onDismiss={handleDismiss}
          styles={styles}
        />
      ))}
    </View>
  );
}

function makeStyles(C: ColorTokens) {
  return StyleSheet.create({
    card: {
      backgroundColor: C.surface,
      borderRadius: ms(16),
      borderWidth: 1,
      borderColor: C.border,
      padding: sizes.md,
      gap: sizes.sm,
      marginBottom: sizes.md,
    },
    header: { flexDirection: 'row', alignItems: 'center', gap: sizes.sm },
    title: { fontSize: mf(16), ...font.bold, color: C.textPrimary, flex: 1 },
    hint: { fontSize: mf(13), ...font.regular, color: C.textSecondary, lineHeight: mf(19) },
    row: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: sizes.sm,
      paddingTop: sizes.sm,
      borderTopWidth: 1,
      borderTopColor: C.border,
    },
    rowText: { flex: 1, minWidth: ms(120) },
    merchant: { fontSize: mf(15), ...font.semibold, color: C.textPrimary },
    money: { fontSize: mf(14), ...font.regular, color: C.textSecondary },
    rowActions: { flexDirection: 'row', alignItems: 'center', gap: ms(4), marginStart: 'auto' },
  });
}
