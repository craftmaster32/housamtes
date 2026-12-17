import { InteractionManager } from 'react-native';

// Opening the app loads in two waves instead of firing ~30 requests at once.
// The server is small: a burst that size makes every request wait (logs showed
// 4-6s each), so the home screen's own data now goes first and the rest follows
// once it's in — or after this cap, so one slow request can't hold back wave two.
export const SECOND_WAVE_MAX_WAIT_MS = 2_500;

/**
 * Runs the first-wave loads, then the second wave once they settle (or once
 * SECOND_WAVE_MAX_WAIT_MS passes). Returns a cancel function for effect cleanup.
 */
export function loadInWaves(
  firstWave: () => Promise<unknown>[],
  secondWave: () => void
): () => void {
  let cancelled = false;
  let started = false;
  let deferred: ReturnType<typeof InteractionManager.runAfterInteractions> | null = null;
  const startSecond = (): void => {
    if (cancelled || started) return;
    started = true;
    deferred = InteractionManager.runAfterInteractions(secondWave);
  };
  const cap = setTimeout(startSecond, SECOND_WAVE_MAX_WAIT_MS);
  void Promise.allSettled(firstWave()).then(() => {
    clearTimeout(cap);
    startSecond();
  });
  return (): void => {
    cancelled = true;
    clearTimeout(cap);
    deferred?.cancel();
  };
}
