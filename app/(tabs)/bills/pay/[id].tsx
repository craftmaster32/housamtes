import { useCallback, useEffect, useMemo, useState } from 'react';
import { View, StyleSheet, ScrollView } from 'react-native';
import { Text } from 'react-native-paper';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, router } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Ionicons } from '@expo/vector-icons';
import { captureError } from '@lib/errorTracking';
import { useAuthStore } from '@stores/authStore';
import { useSettingsStore } from '@stores/settingsStore';
import { useHousematesStore } from '@stores/housematesStore';
import { useExpenseCategoriesStore } from '@stores/expenseCategoriesStore';
import { usePendingPaymentsStore, type PendingPayment } from '@stores/pendingPaymentsStore';
import { usePendingPaymentActions } from '@hooks/usePendingPaymentActions';
import { LoadingSpinner } from '@components/shared/LoadingSpinner';
import { QuickPayButton } from '@components/bills/QuickPayButton';
import { useThemedColors, type ColorTokens } from '@constants/colors';
import { formatFull } from '@constants/currencies';
import { sizes } from '@constants/sizes';
import { font } from '@constants/typography';
import { useHeadingFont } from '@hooks/useHeadingFont';
import { mf, ms } from '@utils/responsive';

type Choice = 'shared' | 'personal' | 'ignore';
type ScreenState =
  | { kind: 'loading' }
  | { kind: 'ready'; payment: PendingPayment }
  | { kind: 'done'; choice: Choice; payment: PendingPayment }
  | { kind: 'already' }
  | { kind: 'missing' }
  | { kind: 'error' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The Housemates quick page a phone Shortcut can open right after an Apple Pay /
 * Google Pay payment: the amount and shop, and three big buttons in the app's
 * own look — Shared, Just me, Ignore. Same actions as the Bills panel.
 */
export default function QuickPayScreen(): React.JSX.Element {
  const { t } = useTranslation();
  const C = useThemedColors();
  const styles = useMemo(() => makeStyles(C), [C]);
  const headingFont = useHeadingFont('bold');
  const params = useLocalSearchParams<{ id?: string }>();
  const id = typeof params.id === 'string' ? params.id : '';
  const houseId = useAuthStore((s) => s.houseId);
  const currencyCode = useSettingsStore((s) => s.currencyCode);
  const loadHousemates = useHousematesStore((s) => s.load);
  const loadCategories = useExpenseCategoriesStore((s) => s.load);
  const fetchOne = usePendingPaymentsStore((s) => s.fetchOne);
  const keepPersonal = usePendingPaymentsStore((s) => s.keepPersonal);
  const { addAsBill, dismiss } = usePendingPaymentActions();

  const [state, setState] = useState<ScreenState>({ kind: 'loading' });
  const [busy, setBusy] = useState<Choice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!houseId) return;
    if (!UUID_RE.test(id)) {
      setState({ kind: 'missing' });
      return;
    }
    let cancelled = false;
    setState({ kind: 'loading' });
    void (async (): Promise<void> => {
      try {
        // "Shared" splits between everyone who lived here that day, so the
        // housemates (and categories) must be loaded before it can be tapped.
        const [found] = await Promise.all([
          fetchOne(houseId, id),
          loadHousemates(houseId),
          loadCategories(houseId),
        ]);
        // The housemates store resolves even when its query fails. Without the
        // housemates, Shared would charge the payer alone, so treat it as a failed load.
        const myId = useAuthStore.getState().profile?.id;
        const { housemates, error: rosterError } = useHousematesStore.getState();
        if (rosterError || !myId || !housemates.some((h) => h.id === myId)) {
          throw new Error('Could not load housemates');
        }
        if (!cancelled) setState(found);
      } catch (err) {
        captureError(err, { context: 'quick-pay-load' });
        // A failed load is not "not found": the payment is still waiting.
        if (!cancelled) setState({ kind: 'error' });
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [id, houseId, attempt, fetchOne, loadHousemates, loadCategories]);

  const choose = useCallback(
    async (choice: Choice): Promise<void> => {
      if (state.kind !== 'ready' || busy) return;
      const payment = state.payment;
      setBusy(choice);
      setError(null);
      try {
        // Each path reports 'already' when it was decided on another screen
        // or phone meanwhile, so the page never claims a save that didn't happen.
        let result: 'done' | 'already' | 'cancelled';
        if (choice === 'shared') {
          const r = await addAsBill(payment);
          result = r === 'added' ? 'done' : r;
        } else if (choice === 'personal') {
          result = await keepPersonal(payment.id);
        } else {
          result = await dismiss(payment);
        }
        if (result === 'cancelled') return;
        setState(result === 'already' ? { kind: 'already' } : { kind: 'done', choice, payment });
      } catch {
        setError(t('quick_pay.error'));
      } finally {
        setBusy(null);
      }
    },
    [state, busy, addAsBill, keepPersonal, dismiss, t]
  );

  const goToBills = useCallback((): void => {
    router.replace('/(tabs)/bills');
  }, []);

  if (state.kind === 'loading') {
    return (
      <SafeAreaView style={styles.screen}>
        <LoadingSpinner />
      </SafeAreaView>
    );
  }

  if (state.kind === 'missing' || state.kind === 'already' || state.kind === 'error') {
    const key = state.kind === 'error' ? 'load_error' : state.kind;
    const icon =
      state.kind === 'already'
        ? 'checkmark-circle-outline'
        : state.kind === 'error'
          ? 'cloud-offline-outline'
          : 'help-circle-outline';
    return (
      <SafeAreaView style={styles.screen}>
        <ScrollView
          contentContainerStyle={styles.center}
          contentInsetAdjustmentBehavior="automatic"
        >
          <Ionicons name={icon} size={ms(48)} color={C.textSecondary} />
          <Text style={[styles.title, headingFont]} selectable>
            {t(`quick_pay.${key}_title`)}
          </Text>
          <Text style={styles.sub} selectable>
            {t(`quick_pay.${key}_body`)}
          </Text>
          {state.kind === 'error' ? (
            <QuickPayButton
              label={t('common.retry')}
              icon="refresh-outline"
              tone="primary"
              onPress={(): void => setAttempt((n) => n + 1)}
            />
          ) : null}
          <QuickPayButton
            label={t('quick_pay.go_to_bills')}
            icon="receipt-outline"
            tone="quiet"
            onPress={goToBills}
          />
        </ScrollView>
      </SafeAreaView>
    );
  }

  const money = formatFull(state.payment.amount, currencyCode);

  if (state.kind === 'done') {
    const doneKey =
      state.choice === 'shared'
        ? 'quick_pay.done_shared'
        : state.choice === 'personal'
          ? 'quick_pay.done_personal'
          : 'quick_pay.done_ignore';
    return (
      <SafeAreaView style={styles.screen}>
        <ScrollView
          contentContainerStyle={styles.center}
          contentInsetAdjustmentBehavior="automatic"
        >
          <View style={styles.doneIcon}>
            <Ionicons name="checkmark" size={ms(36)} color={C.white} />
          </View>
          <Text style={[styles.title, headingFont]} selectable>
            {t(doneKey)}
          </Text>
          <Text style={styles.sub} selectable>
            {money} · {state.payment.merchant}
          </Text>
          <Text style={styles.hint}>{t('quick_pay.close_hint')}</Text>
          <QuickPayButton
            label={t('quick_pay.go_to_bills')}
            icon="receipt-outline"
            tone="quiet"
            onPress={goToBills}
          />
        </ScrollView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.screen}>
      <ScrollView contentContainerStyle={styles.scroll}>
        <View style={styles.card}>
          <View style={styles.cardIcon}>
            <Ionicons name="card-outline" size={ms(26)} color={C.primary} />
          </View>
          <Text style={styles.kicker}>{t('quick_pay.you_paid')}</Text>
          <Text style={[styles.amount, headingFont]} selectable>
            {money}
          </Text>
          <Text style={styles.merchant} numberOfLines={2} selectable>
            {state.payment.merchant}
          </Text>
        </View>

        <Text style={styles.question}>{t('quick_pay.question')}</Text>

        <QuickPayButton
          label={t('quick_pay.shared')}
          sub={t('quick_pay.shared_sub')}
          icon="people-outline"
          tone="primary"
          busy={busy === 'shared'}
          disabled={busy !== null}
          onPress={(): void => void choose('shared')}
        />
        <QuickPayButton
          label={t('quick_pay.personal')}
          sub={t('quick_pay.personal_sub')}
          icon="person-outline"
          tone="secondary"
          busy={busy === 'personal'}
          disabled={busy !== null}
          onPress={(): void => void choose('personal')}
        />
        <QuickPayButton
          label={t('quick_pay.ignore')}
          sub={t('quick_pay.ignore_sub')}
          icon="close-outline"
          tone="quiet"
          busy={busy === 'ignore'}
          disabled={busy !== null}
          onPress={(): void => void choose('ignore')}
        />
        {error ? (
          <Text style={styles.error} accessibilityRole="alert" selectable>
            {error}
          </Text>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

function makeStyles(C: ColorTokens) {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: C.background },
    scroll: { padding: sizes.lg, gap: sizes.md, maxWidth: 520, width: '100%', alignSelf: 'center' },
    center: {
      flexGrow: 1,
      alignItems: 'center',
      justifyContent: 'center',
      padding: sizes.lg,
      gap: sizes.md,
      maxWidth: 520,
      width: '100%',
      alignSelf: 'center',
    },
    card: {
      backgroundColor: C.surface,
      borderRadius: ms(24),
      borderWidth: 1,
      borderColor: C.border,
      paddingVertical: sizes.xl,
      paddingHorizontal: sizes.lg,
      alignItems: 'center',
      gap: ms(4),
      marginTop: sizes.lg,
    },
    cardIcon: {
      width: ms(52),
      height: ms(52),
      borderRadius: ms(26),
      backgroundColor: C.primaryTint,
      alignItems: 'center',
      justifyContent: 'center',
      marginBottom: sizes.sm,
    },
    kicker: { fontSize: mf(14), ...font.medium, color: C.textSecondary },
    amount: { fontSize: mf(40), color: C.textPrimary },
    merchant: { fontSize: mf(17), ...font.semibold, color: C.textPrimary, textAlign: 'center' },
    question: {
      fontSize: mf(16),
      ...font.semibold,
      color: C.textPrimary,
      marginTop: sizes.sm,
      textAlign: 'center',
    },
    title: { fontSize: mf(22), color: C.textPrimary, textAlign: 'center' },
    sub: { fontSize: mf(15), ...font.regular, color: C.textSecondary, textAlign: 'center' },
    hint: { fontSize: mf(13), ...font.regular, color: C.textSecondary, textAlign: 'center' },
    doneIcon: {
      width: ms(72),
      height: ms(72),
      borderRadius: ms(36),
      backgroundColor: C.success,
      alignItems: 'center',
      justifyContent: 'center',
    },
    error: { fontSize: mf(14), ...font.medium, color: C.danger, textAlign: 'center' },
  });
}
