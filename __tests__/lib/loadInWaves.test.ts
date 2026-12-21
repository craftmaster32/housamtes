import {
  loadInWaves,
  SECOND_WAVE_CONCURRENCY,
  SECOND_WAVE_MAX_WAIT_MS,
  SECOND_WAVE_TASK_TIMEOUT_MS,
} from '@lib/loadInWaves';

jest.mock('react-native', () => ({
  InteractionManager: {
    runAfterInteractions: (fn: () => void): { cancel: () => void } => {
      fn();
      return { cancel: jest.fn() };
    },
  },
}));

/** A promise we settle by hand. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

describe('loadInWaves', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('starts the second wave only after the first wave is in', async () => {
    const first = deferred();
    const second = jest.fn();

    loadInWaves(() => [first.promise], [second]);
    expect(second).not.toHaveBeenCalled();

    first.resolve();
    await flush();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('does not start the second wave after a short wait if the first is still loading', () => {
    const first = deferred();
    const second = jest.fn();

    loadInWaves(() => [first.promise], [second]);
    // The old 2.5s cap piled wave two on top of a slow wave one.
    jest.advanceTimersByTime(2_500);
    expect(second).not.toHaveBeenCalled();
  });

  it('starts the second wave after the wait cap if the first wave hangs', () => {
    const first = deferred();
    const second = jest.fn();

    loadInWaves(() => [first.promise], [second]);
    jest.advanceTimersByTime(SECOND_WAVE_MAX_WAIT_MS);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('never runs the second wave twice', async () => {
    const first = deferred();
    const second = jest.fn();

    loadInWaves(() => [first.promise], [second]);
    jest.advanceTimersByTime(SECOND_WAVE_MAX_WAIT_MS);
    first.resolve();
    await flush();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('does not run the second wave once cancelled', async () => {
    const first = deferred();
    const second = jest.fn();

    const cancel = loadInWaves(() => [first.promise], [second]);
    cancel();
    first.resolve();
    await flush();
    jest.advanceTimersByTime(SECOND_WAVE_MAX_WAIT_MS);
    expect(second).not.toHaveBeenCalled();
  });

  it('runs only a few second-wave loads at a time', async () => {
    const loads = Array.from({ length: SECOND_WAVE_CONCURRENCY + 2 }, () => deferred());
    const tasks = loads.map((d) => jest.fn(() => d.promise));

    loadInWaves(() => [], tasks);
    await flush();
    expect(tasks.filter((t) => t.mock.calls.length > 0)).toHaveLength(SECOND_WAVE_CONCURRENCY);

    loads[0].resolve();
    await flush();
    expect(tasks.filter((t) => t.mock.calls.length > 0)).toHaveLength(SECOND_WAVE_CONCURRENCY + 1);
  });

  it('keeps going when a second-wave load fails', async () => {
    const tasks = Array.from({ length: SECOND_WAVE_CONCURRENCY + 1 }, () =>
      jest.fn(() => Promise.reject(new Error('offline')))
    );

    loadInWaves(() => [], tasks);
    await flush();
    tasks.forEach((t) => expect(t).toHaveBeenCalledTimes(1));
  });

  it('stops starting new loads once cancelled', async () => {
    const loads = Array.from({ length: SECOND_WAVE_CONCURRENCY + 1 }, () => deferred());
    const tasks = loads.map((d) => jest.fn(() => d.promise));

    const cancel = loadInWaves(() => [], tasks);
    await flush();
    cancel();
    loads[0].resolve();
    await flush();
    expect(tasks[SECOND_WAVE_CONCURRENCY]).not.toHaveBeenCalled();
  });

  it('frees the slot of a load that never answers, once, at its deadline', async () => {
    const stuck = Array.from({ length: SECOND_WAVE_CONCURRENCY }, () => deferred());
    const replacements = Array.from({ length: SECOND_WAVE_CONCURRENCY }, () => deferred());
    const final = jest.fn(() => Promise.resolve());
    const stuckTasks = stuck.map((d) => jest.fn(() => d.promise));
    const replacementTasks = replacements.map((d) => jest.fn(() => d.promise));

    loadInWaves(() => [], [...stuckTasks, ...replacementTasks, final]);
    await flush();
    replacementTasks.forEach((t) => expect(t).not.toHaveBeenCalled());

    // The deadlines free the three stuck slots, so the replacements start.
    jest.advanceTimersByTime(SECOND_WAVE_TASK_TIMEOUT_MS);
    await flush();
    replacementTasks.forEach((t) => expect(t).toHaveBeenCalledTimes(1));
    expect(final).not.toHaveBeenCalled();

    // The stuck loads answering late must not free their slots a second time.
    stuck.forEach((d) => d.resolve());
    await flush();
    expect(final).not.toHaveBeenCalled();

    // A replacement finishing frees one slot, and the last load starts once.
    replacements[0].resolve();
    await flush();
    expect(final).toHaveBeenCalledTimes(1);
  });
});
