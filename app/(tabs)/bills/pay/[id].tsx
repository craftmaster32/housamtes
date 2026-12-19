import { useCallback, useEffect, useMemo, useState } from 'react';
import { View, StyleSheet, Pressable, ScrollView } from 'react-native';
import { Text } from 'react-native-paper';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, router } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Ionicons } from '@expo/vector-icons';
import { supabase } from '@lib/supabase';
import { captureError } from '@lib/errorTracking';
import { useAuthStore } from '@stores/authStore';
import { useSettingsStore } from '@stores/settingsStore';
import { useHousematesStore } from '@stores/housematesStore';
import { useExpenseCategoriesStore } from '@stores/expenseCategoriesStore';
import { usePendingPaymentsStore, type PendingPayment } from '@stores/pendingPaymentsStore';
import { usePendingPaymentActions } from '@hooks/usePendingPaymentActions';
import { LoadingSpinner } from '@components/shared/LoadingSpinner';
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
  | { kind: 'missing' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The Housemates quick page a phone Shortcut opens right after an Apple Pay /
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
  const keepPersonal = usePendingPaymentsStore((s) => s.keepPersonal);
  const { addAsBill, dismiss } = usePendingPaymentActions();

  const [state, setState] = useState<ScreenState>({ kind: 'loading' });
  const [busy, setBusy] = useState<Choice | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!houseId) return;
    if (!UUID_RE.test(id)) {
      setState({ kind: 'missing' });
      return;
    }
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        // "Shared" splits between everyone who lived here that day, so the
        // housemates (and categories) must be loaded before it can be tapped.
        const [{ data, error: loadErr }] = await Promise.all([
          supabase
            .from('pending_payments')
            .select('id, amount, merchant, card, source, paid_at, status')
            .eq('id', id)
            .eq('house_id', houseId)
            .maybeSingle(),
          loadHousemates(houseId),
          loadCategories(houseId),
        ]);
        if (cancelled) return;
        if (loadErr) throw loadErr;
        const row = data as {
          id: string;
          amount: number | string;
          merchant: string;
          card: string | null;
          source: string;
          paid_at: string;
          status: string;
        } | null;
        if (!row) return setState({ kind: 'missing' });
        if (row.status !== 'pending') return setState({ kind: 'already' });
        setState({
          kind: 'ready',
          payment: {
            id: row.id,
            amount: Number(row.amount),
            merchant: row.merchant,
            card: row.card,
            source:
              row.source === 'google_pay' || row.source === 'other' ? row.source : 'apple_pay',
            paidAt: row.paid_at,
          },
        });
      } catch (err) {
        captureError(err, { context: 'quick-pay-load' });
        if (!cancelled) setState({ kind: 'missing' });
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [id, houseId, loadHousemates, loadCategories]);

  const choose = useCallback(
    async (choice: Choice): Promise<void> => {
      if (state.kind !== 'ready' || busy) return;
      const payment = state.payment;
      setBusy(choice);
      setError(null);
      try {
        if (choice === 'shared') {
          const result = await addAsBill(payment);
          if (result === 'cancelled') return;
          if (result === 'already') return setState({ kind: 'already' });
        } else if (choice === 'personal') {
          await keepPersonal(payment.id);
        } else {
          await dismiss(payment);
        }
        setState({ kind: 'done', choice, payment });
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

  if (state.kind === 'missing' || state.kind === 'already') {
    return (
      <SafeAreaView style={styles.screen}>
        <View style={styles.center}>
          <Ionicons
            name={state.kind === 'already' ? 'checkmark-circle-outline' : 'help-circle-outline'}
            size={ms(48)}
            color={C.textSecondary}
          />
          <Text style={[styles.title, headingFont]}>
            {t(state.kind === 'already' ? 'quick_pay.already_title' : 'quick_pay.missing_title')}
          </Text>
          <Text style={styles.sub}>
            {t(state.kind === 'already' ? 'quick_pay.already_body' : 'quick_pay.missing_body')}
          </Text>
          <BigButton
            label={t('quick_pay.go_to_bills')}
            icon="receipt-outline"
            tone="quiet"
            onPress={goToBills}
            styles={styles}
            C={C}
          />
        </View>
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
        <View style={styles.center}>
          <View style={styles.doneIcon}>
            <Ionicons name="checkmark" size={ms(36)} color={C.white} />
          </View>
          <Text style={[styles.title, headingFont]}>{t(doneKey)}</Text>
          <Text style={styles.sub}>
            {money} · {state.payment.merchant}
          </Text>
          <Text style={styles.hint}>{t('quick_pay.close_hint')}</Text>
          <BigButton
            label={t('quick_pay.go_to_bills')}
            icon="receipt-outline"
            tone="quiet"
            onPress={goToBills}
            styles={styles}
            C={C}
          />
        </View>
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
          <Text style={[styles.amount, headingFont]}>{money}</Text>
          <Text style={styles.merchant} numberOfLines={2}>
            {state.payment.merchant}
          </Text>
        </View>

        <Text style={styles.question}>{t('quick_pay.question')}</Text>

        <BigButton
          label={t('quick_pay.shared')}
          sub={t('quick_pay.shared_sub')}
          icon="people-outline"
          tone="primary"
          busy={busy === 'shared'}
          disabled={busy !== null}
          onPress={(): void => void choose('shared')}
          styles={styles}
          C={C}
        />
        <BigButton
          label={t('quick_pay.personal')}
          sub={t('quick_pay.personal_sub')}
          icon="person-outline"
          tone="secondary"
          busy={busy === 'personal'}
          disabled={busy !== null}
          onPress={(): void => void choose('personal')}
          styles={styles}
          C={C}
        />
        <BigButton
          label={t('quick_pay.ignore')}
          sub={t('quick_pay.ignore_sub')}
          icon="close-outline"
          tone="quiet"
          busy={busy === 'ignore'}
          disabled={busy !== null}
          onPress={(): void => void choose('ignore')}
          styles={styles}
          C={C}
        />
        {error ? (
          <Text style={styles.error} accessibilityRole="alert">
            {error}
          </Text>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

interface BigButtonProps {
  label: string;
  sub?: string;
  icon: keyof typeof Ionicons.glyphMap;
  tone: 'primary' | 'secondary' | 'quiet';
  busy?: boolean;
  disabled?: boolean;
  onPress: () => void;
  styles: ReturnType<typeof makeStyles>;
  C: ColorTokens;
}

function BigButton({
  label,
  sub,
  icon,
  tone,
  busy,
  disabled,
  onPress,
  styles,
  C,
}: BigButtonProps): React.JSX.Element {
  const fg = tone === 'primary' ? C.white : C.textPrimary;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={sub ? `${label}. ${sub}` : label}
      accessibilityState={{ disabled: !!disabled, busy: !!busy }}
      style={({ pressed }) => [
        styles.big,
        tone === 'primary' && styles.bigPrimary,
        tone === 'secondary' && styles.bigSecondary,
        tone === 'quiet' && styles.bigQuiet,
        (pressed || busy) && styles.bigPressed,
        disabled && !busy && styles.bigDisabled,
      ]}
    >
      <Ionicons name={busy ? 'hourglass-outline' : icon} size={ms(24)} color={fg} />
      <View style={styles.bigText}>
        <Text style={[styles.bigLabel, { color: fg }]}>{label}</Text>
        {sub ? (
          <Text style={[styles.bigSub, { color: tone === 'primary' ? C.white : C.textSecondary }]}>
            {sub}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

function makeStyles(C: ColorTokens) {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: C.background },
    scroll: { padding: sizes.lg, gap: sizes.md, maxWidth: 520, width: '100%', alignSelf: 'center' },
    center: {
      flex: 1,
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
    big: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: sizes.md,
      minHeight: ms(72),
      borderRadius: ms(18),
      paddingHorizontal: sizes.lg,
      paddingVertical: sizes.md,
    },
    bigPrimary: { backgroundColor: C.primary },
    bigSecondary: { backgroundColor: C.surface, borderWidth: 1, borderColor: C.border },
    bigQuiet: { backgroundColor: 'transparent', borderWidth: 1, borderColor: C.border },
    bigPressed: { opacity: 0.85 },
    bigDisabled: { opacity: 0.5 },
    bigText: { flex: 1, gap: ms(2) },
    bigLabel: { fontSize: mf(18), ...font.bold },
    bigSub: { fontSize: mf(13), ...font.regular },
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
