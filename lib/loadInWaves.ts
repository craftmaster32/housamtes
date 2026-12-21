import { InteractionManager } from 'react-native';

// Opening the app loads in two waves instead of firing ~30 requests at once.
// The server is small and answers only a few requests at a time: a burst of ~25
// made every request wait 15-18s (logs, Dec 20), while one request alone takes
// well under 2s. So the home screen's own data goes first, and the rest follows
// only once it's in, a few requests at a time.
//
// The cap is a safety net for a wave-one request that hangs. It is long on
// purpose: starting wave two early piles its requests on top of wave one's and
// slows down the screen the person is looking at.
export const SECOND_WAVE_MAX_WAIT_MS = 15_000;
// How many second-wave loads run at the same time.
export const SECOND_WAVE_CONCURRENCY = 3;
// A second-wave load that hasn't answered by then gives up its slot, so one
// request stuck on a dead connection can't hold back the loads queued behind
// it. The request itself keeps going and still updates its screen if it ends.
export const SECOND_WAVE_TASK_TIMEOUT_MS = 20_000;

/** One second-wave load. A returned promise holds its slot until it settles. */
export type WaveTask = () => unknown;

/**
 * Runs the first-wave loads, then the second-wave loads once they settle (or
 * once SECOND_WAVE_MAX_WAIT_MS passes), at most SECOND_WAVE_CONCURRENCY at a
 * time. Returns a cancel function for effect cleanup: loads not yet started
 * never start.
 */
export function loadInWaves(
  firstWave: () => Promise<unknown>[],
  secondWave: WaveTask[]
): () => void {
  let cancelled = false;
  let started = false;
  let deferred: ReturnType<typeof InteractionManager.runAfterInteractions> | null = null;

  const runSecondWave = (): void => {
    const queue = [...secondWave];
    const next = (): void => {
      if (cancelled) return;
      const task = queue.shift();
      if (!task) return;
      let released = false;
      let deadline: ReturnType<typeof setTimeout> | null = null;
      // Frees this task's slot exactly once: when it settles or at its deadline,
      // whichever comes first.
      const release = (): void => {
        if (released) return;
        released = true;
        if (deadline) clearTimeout(deadline);
        next();
      };
      let result: unknown;
      try {
        result = task();
      } catch {
        result = undefined;
      }
      deadline = setTimeout(release, SECOND_WAVE_TASK_TIMEOUT_MS);
      void Promise.resolve(result)
        .catch(() => undefined)
        .then(release);
    };
    for (let i = 0; i < SECOND_WAVE_CONCURRENCY; i++) next();
  };

  const startSecond = (): void => {
    if (cancelled || started) return;
    started = true;
    deferred = InteractionManager.runAfterInteractions(runSecondWave);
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
