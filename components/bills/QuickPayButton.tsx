import { useMemo } from 'react';
import { View, StyleSheet, Pressable } from 'react-native';
import { Text } from 'react-native-paper';
import { Ionicons } from '@expo/vector-icons';
import { useThemedColors, type ColorTokens } from '@constants/colors';
import { sizes } from '@constants/sizes';
import { font } from '@constants/typography';
import { mf, ms } from '@utils/responsive';

interface QuickPayButtonProps {
  label: string;
  sub?: string;
  icon: keyof typeof Ionicons.glyphMap;
  tone: 'primary' | 'secondary' | 'quiet';
  busy?: boolean;
  disabled?: boolean;
  onPress: () => void;
}

/** A big, easy-to-hit choice button for the phone-payment quick page. */
export function QuickPayButton({
  label,
  sub,
  icon,
  tone,
  busy,
  disabled,
  onPress,
}: QuickPayButtonProps): React.JSX.Element {
  const C = useThemedColors();
  const styles = useMemo(() => makeStyles(C), [C]);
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
        tone === 'primary' && styles.primary,
        tone === 'secondary' && styles.secondary,
        tone === 'quiet' && styles.quiet,
        (pressed || busy) && styles.pressed,
        disabled && !busy && styles.disabled,
      ]}
    >
      <Ionicons name={busy ? 'hourglass-outline' : icon} size={ms(24)} color={fg} />
      <View style={styles.text}>
        <Text style={[styles.label, { color: fg }]}>{label}</Text>
        {sub ? (
          <Text style={[styles.sub, { color: tone === 'primary' ? C.white : C.textSecondary }]}>
            {sub}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- inferred style map
function makeStyles(C: ColorTokens) {
  return StyleSheet.create({
    big: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: sizes.md,
      minHeight: ms(72),
      borderRadius: ms(18),
      paddingHorizontal: sizes.lg,
      paddingVertical: sizes.md,
    },
    primary: { backgroundColor: C.primary },
    secondary: { backgroundColor: C.surface, borderWidth: 1, borderColor: C.border },
    quiet: { backgroundColor: 'transparent', borderWidth: 1, borderColor: C.border },
    pressed: { opacity: 0.85 },
    disabled: { opacity: 0.5 },
    text: { flex: 1, gap: ms(2) },
    label: { fontSize: mf(18), ...font.bold },
    sub: { fontSize: mf(13), ...font.regular },
  });
}
