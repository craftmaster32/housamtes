import { useEffect, useState, useCallback, useMemo } from 'react';
import { View, StyleSheet, ScrollView, Pressable, Share, Platform } from 'react-native';
import { Text } from 'react-native-paper';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LoadingSpinner } from '@components/shared/LoadingSpinner';
import { Ionicons } from '@expo/vector-icons';
import { goBack } from '@stores/navigationStore';
import { useTranslation } from 'react-i18next';
import { supabase, SUPABASE_URL } from '@lib/supabase';
import { captureError } from '@lib/errorTracking';
import { useAuthStore } from '@stores/authStore';
import { Alert } from '@lib/alert';
import { useThemedColors, type ColorTokens } from '@constants/colors';
import { sizes } from '@constants/sizes';
import { font } from '@constants/typography';
import { useHeadingFont } from '@hooks/useHeadingFont';
import { useLanguageStore } from '@stores/languageStore';
import { isRTL } from '@lib/i18n';

import { mf, ms } from '@utils/responsive';
const FUNCTION_URL = `${SUPABASE_URL}/functions/v1/payment-capture`;
// The quick page lives in this same web app; on the phone app there's no web address.
const QUICK_PAGE_URL =
  Platform.OS === 'web' && typeof window !== 'undefined'
    ? `${window.location.origin}/bills/pay/`
    : null;

/**
 * Set up "tap to pay → Housemates asks to add it as a bill". Shows the user's
 * private key, the address the phone sends payments to, and step-by-step
 * instructions for an iPhone Shortcuts automation (plus a short Android note).
 */
export default function WalletPaymentsScreen(): React.JSX.Element {
  const { t } = useTranslation();
  const userId = useAuthStore((s) => s.user?.id);
  const language = useLanguageStore((s) => s.language);
  const isRTLMode = isRTL(language);
  const C = useThemedColors();
  const styles = useMemo(() => makeStyles(C), [C]);
  const headingFont = useHeadingFont('bold');

  const [token, setToken] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        // The token column is no longer directly readable (housemates must not
        // see each other's token) — fetch our own via the SECURITY DEFINER RPC.
        const { data, error } = await supabase.rpc('get_my_payment_capture_token');
        if (cancelled) return;
        if (!error && data) {
          setToken(data as string);
        }
      } catch (err) {
        if (!cancelled) captureError(err, { context: 'payment-capture-token-load', userId });
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [userId]);

  // On the web, sharing can be unsupported, and closing the share sheet counts
  // as an error. Ignore the close; for anything else show the text to copy.
  const shareText = useCallback(
    async (message: string): Promise<void> => {
      try {
        await Share.share({ message });
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        Alert.alert(t('wallet_payments.share_failed'), message);
      }
    },
    [t]
  );

  const handleShareToken = useCallback(async (): Promise<void> => {
    if (!token) return;
    await shareText(token);
  }, [token, shareText]);

  const handleShareUrl = useCallback(async (): Promise<void> => {
    await shareText(FUNCTION_URL);
  }, [shareText]);
  const handleShareQuickPage = useCallback(async (): Promise<void> => {
    if (QUICK_PAGE_URL) await shareText(QUICK_PAGE_URL);
  }, [shareText]);

  const handleRegenerate = useCallback((): void => {
    Alert.alert(t('wallet_payments.reset_title'), t('wallet_payments.reset_body'), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('common.reset'),
        style: 'destructive',
        onPress: async (): Promise<void> => {
          if (!userId) return;
          setIsLoading(true);
          try {
            const { data, error } = await supabase.rpc('reset_my_payment_capture_token');
            if (error || !data) {
              Alert.alert(t('common.error'), t('wallet_payments.reset_error'));
              return;
            }
            setToken(data as string);
          } catch {
            Alert.alert(t('common.error'), t('wallet_payments.reset_error'));
          } finally {
            setIsLoading(false);
          }
        },
      },
    ]);
  }, [userId, t]);

  const handleBack = useCallback((): void => {
    goBack();
  }, []);

  return (
    <SafeAreaView style={styles.root} edges={['top']}>
      <View style={styles.header}>
        <Pressable
          onPress={handleBack}
          style={styles.backBtn}
          accessible
          accessibilityRole="button"
          accessibilityLabel={t('wallet_payments.go_back')}
        >
          <Ionicons
            name={isRTLMode ? 'chevron-forward' : 'chevron-back'}
            size={24}
            color={C.primary}
          />
        </Pressable>
        <Text style={[styles.title, headingFont]}>{t('wallet_payments.title')}</Text>
        <View style={styles.backBtn} />
      </View>

      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.card}>
          <View style={styles.iconRow}>
            <Ionicons name="card-outline" size={26} color={C.primary} />
            <Text style={styles.cardTitle}>{t('wallet_payments.how_it_works')}</Text>
          </View>
          <Text style={styles.cardBody}>{t('wallet_payments.how_it_works_body')}</Text>
        </View>

        <Text style={styles.sectionLabel}>{t('wallet_payments.step1_title')}</Text>
        <Text style={styles.hint}>{t('wallet_payments.step1_hint')}</Text>
        <View style={styles.card}>
          {isLoading ? (
            <View style={styles.loadingRow}>
              <LoadingSpinner size={64} />
            </View>
          ) : token ? (
            <>
              <Text style={styles.tokenText} selectable>
                {token}
              </Text>
              <View style={styles.tokenActions}>
                <Pressable
                  style={styles.copyBtn}
                  onPress={handleShareToken}
                  accessible
                  accessibilityRole="button"
                  accessibilityLabel={t('wallet_payments.share_token')}
                  accessibilityHint={t('wallet_payments.share_token_hint')}
                >
                  <Ionicons name="share-outline" size={16} color={C.primary} />
                  <Text style={styles.copyBtnText}>{t('wallet_payments.share_copy')}</Text>
                </Pressable>
                <Pressable
                  style={styles.resetBtn}
                  onPress={handleRegenerate}
                  accessible
                  accessibilityRole="button"
                  accessibilityLabel={t('wallet_payments.reset_token')}
                  accessibilityHint={t('wallet_payments.reset_token_hint')}
                >
                  <Text style={styles.resetBtnText}>{t('common.reset')}</Text>
                </Pressable>
              </View>
            </>
          ) : (
            <Text style={styles.errorText} selectable>
              {t('wallet_payments.load_error')}
            </Text>
          )}
        </View>

        <Text style={styles.sectionLabel}>{t('wallet_payments.step2_title')}</Text>
        <Text style={styles.hint}>{t('wallet_payments.step2_hint')}</Text>
        <View style={styles.card}>
          <Text style={styles.tokenText} selectable>
            {FUNCTION_URL}
          </Text>
          <Pressable
            style={styles.copyBtn}
            onPress={handleShareUrl}
            accessible
            accessibilityRole="button"
            accessibilityLabel={t('wallet_payments.share_url')}
          >
            <Ionicons name="share-outline" size={16} color={C.primary} />
            <Text style={styles.copyBtnText}>{t('wallet_payments.share_copy')}</Text>
          </Pressable>
        </View>

        <Text style={styles.sectionLabel}>{t('wallet_payments.step3_title')}</Text>
        <View style={styles.card}>
          {(
            [
              t('wallet_payments.step3_1'),
              t('wallet_payments.step3_2'),
              t('wallet_payments.step3_3'),
              t('wallet_payments.step3_4'),
              t('wallet_payments.step3_5'),
              t('wallet_payments.step3_6'),
              t('wallet_payments.step3_7'),
              t('wallet_payments.step3_8'),
              t('wallet_payments.step3_9'),
              t('wallet_payments.step3_10'),
            ] as string[]
          ).map((step, i) => (
            <View key={i} style={[styles.stepRow, i > 0 && styles.stepBorder]}>
              <View style={styles.stepNum}>
                <Text style={styles.stepNumText}>{i + 1}</Text>
              </View>
              <Text style={styles.stepText}>{step}</Text>
            </View>
          ))}
        </View>

        {QUICK_PAGE_URL ? (
          <>
            <Text style={styles.sectionLabel}>{t('wallet_payments.quick_title')}</Text>
            <Text style={styles.hint}>{t('wallet_payments.quick_hint')}</Text>
            <View style={styles.card}>
              <Text style={styles.tokenText} selectable>
                {QUICK_PAGE_URL}
              </Text>
              <Pressable
                style={styles.copyBtn}
                onPress={handleShareQuickPage}
                accessible
                accessibilityRole="button"
                accessibilityLabel={t('wallet_payments.share_quick')}
              >
                <Ionicons name="share-outline" size={16} color={C.primary} />
                <Text style={styles.copyBtnText}>{t('wallet_payments.share_copy')}</Text>
              </Pressable>
            </View>
            <View style={styles.card}>
              {(
                [
                  t('wallet_payments.quick_1'),
                  t('wallet_payments.quick_2'),
                  t('wallet_payments.quick_3'),
                  t('wallet_payments.quick_4'),
                  t('wallet_payments.quick_5'),
                ] as string[]
              ).map((step, i) => (
                <View key={i} style={[styles.stepRow, i > 0 && styles.stepBorder]}>
                  <View style={styles.stepNum}>
                    <Text style={styles.stepNumText}>{i + 1}</Text>
                  </View>
                  <Text style={styles.stepText}>{step}</Text>
                </View>
              ))}
            </View>
          </>
        ) : null}

        <Text style={styles.sectionLabel}>{t('wallet_payments.android_title')}</Text>
        <View style={styles.card}>
          <View style={styles.row}>
            <Ionicons name="logo-android" size={20} color={C.primary} style={styles.icon} />
            <Text style={styles.cardBody}>{t('wallet_payments.android_body')}</Text>
          </View>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

function makeStyles(C: ColorTokens) {
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: C.background },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: sizes.md,
      paddingVertical: sizes.sm,
      borderBottomWidth: 1,
      borderBottomColor: C.border,
    },
    backBtn: { width: ms(44), height: ms(44), alignItems: 'flex-start', justifyContent: 'center' },
    title: { fontSize: mf(17), ...font.bold, color: C.textPrimary },
    content: { padding: sizes.lg, gap: sizes.sm, paddingBottom: ms(40) },
    sectionLabel: {
      fontSize: mf(12),
      color: C.textSecondary,
      ...font.semibold,
      textTransform: 'uppercase',
      letterSpacing: 0.8,
      marginTop: sizes.sm,
      marginBottom: sizes.xs,
    },
    hint: { fontSize: mf(13), color: C.textSecondary, ...font.regular, marginBottom: ms(4) },
    card: {
      backgroundColor: C.surface,
      borderRadius: ms(16),
      overflow: 'hidden',
      padding: sizes.md,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: ms(2) },
      shadowOpacity: 0.08,
      shadowRadius: 8,
      elevation: 2,
      gap: sizes.sm,
    },
    iconRow: { flexDirection: 'row', alignItems: 'center', gap: sizes.sm },
    cardTitle: { fontSize: mf(16), ...font.bold, color: C.textPrimary },
    cardBody: { fontSize: mf(14), color: C.textSecondary, ...font.regular, lineHeight: mf(21) },
    loadingRow: { alignItems: 'center', paddingVertical: sizes.md },
    tokenText: {
      fontSize: mf(13),
      ...font.regular,
      color: C.textPrimary,
      fontFamily: 'monospace',
      backgroundColor: C.background,
      borderRadius: ms(8),
      padding: sizes.sm,
      lineHeight: mf(20),
    },
    tokenActions: { flexDirection: 'row', gap: sizes.sm },
    copyBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: ms(6),
      paddingHorizontal: ms(14),
      paddingVertical: ms(8),
      minHeight: ms(44),
      borderRadius: ms(8),
      borderWidth: 1.5,
      borderColor: C.primary,
      backgroundColor: 'transparent',
    },
    copyBtnText: { fontSize: mf(14), ...font.semibold, color: C.primary },
    resetBtn: {
      paddingHorizontal: ms(14),
      paddingVertical: ms(8),
      minHeight: ms(44),
      borderRadius: ms(8),
      borderWidth: 1,
      borderColor: C.border,
      justifyContent: 'center',
    },
    resetBtnText: { fontSize: mf(14), ...font.semibold, color: C.textSecondary },
    errorText: { fontSize: mf(14), color: C.negative, ...font.regular, textAlign: 'center' },
    stepRow: {
      flexDirection: 'row',
      gap: sizes.sm,
      paddingVertical: sizes.sm,
      alignItems: 'flex-start',
    },
    stepBorder: { borderTopWidth: 1, borderTopColor: C.border },
    stepNum: {
      width: ms(24),
      height: ms(24),
      borderRadius: ms(12),
      backgroundColor: C.primary + '20',
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
      marginTop: ms(1),
    },
    stepNumText: { fontSize: mf(12), ...font.bold, color: C.primary },
    stepText: {
      flex: 1,
      fontSize: mf(14),
      color: C.textSecondary,
      ...font.regular,
      lineHeight: mf(21),
    },
    row: { flexDirection: 'row', gap: sizes.sm, alignItems: 'flex-start' },
    icon: { fontSize: mf(22), marginTop: ms(2) },
  });
}
