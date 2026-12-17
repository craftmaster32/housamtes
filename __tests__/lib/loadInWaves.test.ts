import { loadInWaves, SECOND_WAVE_MAX_WAIT_MS } from '@lib/loadInWaves';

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

describe('loadInWaves', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('starts the second wave only after the first wave is in', async () => {
    const first = deferred();
    const second = jest.fn();

    loadInWaves(() => [first.promise], second);
    expect(second).not.toHaveBeenCalled();

    first.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('starts the second wave after the wait cap if the first wave is slow', () => {
    const first = deferred();
    const second = jest.fn();

    loadInWaves(() => [first.promise], second);
    jest.advanceTimersByTime(SECOND_WAVE_MAX_WAIT_MS);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('never runs the second wave twice', async () => {
    const first = deferred();
    const second = jest.fn();

    loadInWaves(() => [first.promise], second);
    jest.advanceTimersByTime(SECOND_WAVE_MAX_WAIT_MS);
    first.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('does not run the second wave once cancelled', async () => {
    const first = deferred();
    const second = jest.fn();

    const cancel = loadInWaves(() => [first.promise], second);
    cancel();
    first.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.advanceTimersByTime(SECOND_WAVE_MAX_WAIT_MS);
    expect(second).not.toHaveBeenCalled();
  });
});
