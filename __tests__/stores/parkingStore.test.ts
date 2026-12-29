/**
 * QA — parkingStore
 *
 * Covers:
 *  1. isDateConflict — pure logic, all date/status combinations
 *  2. claim — server-side guard, DB error, empty-name scenario
 *  3. release — null-current no-op, DB error
 *  4. addReservation — client-side conflict guard, DB error
 *  5. checkReservationAutoApply — already occupied, server guard, successful auto-claim,
 *     freeing the spot once the holder's slot has ended
 *  6. approveReservation — ⚠️ BUG: DB error not caught, state mutated anyway
 *  7. cancelReservation — ⚠️ BUG: DB error not caught, item removed from state anyway
 *
 * BUGS PROVEN HERE (marked ⚠️):
 *  ⚠️  approveReservation: DB failure still updates local state (optimistic, no rollback)
 *  ⚠️  cancelReservation: DB failure still removes from local state (optimistic, no rollback)
 *  ⚠️  claim: name can be empty string if profile hasn't loaded yet → DB row has occupant=""
 *  ⚠️  addReservation: conflict check is client-side only — stale local state can miss conflicts
 */

import {
  isDateConflict,
  isReservationPastDue,
  isVoteChangeLocked,
  tallyParkingReservationVotes,
  findBlockedReservation,
  findEndedReservation,
  useParkingStore,
  __resetParkingVoteGuards,
  type ParkingReservation,
} from '../../stores/parkingStore';
import { ok, fail, dbResult } from '../__helpers__/supabaseMock';
import { useAuthStore } from '../../stores/authStore';

// ── Module mocks ──────────────────────────────────────────────────────────────

const mockFrom = jest.fn();
const mockRpc = jest.fn();

jest.mock('@lib/supabase', () => ({
  supabase: {
    from: (...a: unknown[]): unknown => mockFrom(...a),
    rpc: (...a: unknown[]): unknown => mockRpc(...a),
    channel: jest.fn(() => ({ on: jest.fn().mockReturnThis(), subscribe: jest.fn() })),
    removeChannel: jest.fn(),
    auth: {
      getSession: jest.fn().mockResolvedValue({ data: { session: { user: { id: 'u1' } } } }),
    },
  },
}));

jest.mock('@lib/notifyHousemates', () => ({
  notifyHousemates: jest.fn().mockResolvedValue(undefined),
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

function reservation(overrides: Partial<ParkingReservation> = {}): ParkingReservation {
  return {
    id: 'r1',
    requestedBy: 'Alice',
    date: '2026-04-20',
    note: '',
    status: 'pending',
    createdAt: '2026-04-18T10:00:00Z',
    votes: [],
    ...overrides,
  };
}

function localDateStr(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// A date far enough ahead of "now" that isReservationPastDue is always false,
// for tests that don't care about the voting-deadline guards.
function futureDateStr(daysAhead: number): string {
  const d = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

beforeEach(() => {
  useParkingStore.setState({ current: null, reservations: [], isLoading: false });
  __resetParkingVoteGuards();
  jest.clearAllMocks();
  mockFrom.mockReset();
  mockRpc.mockReset();
});

// ─────────────────────────────────────────────────────────────────────────────
// 1. isDateConflict — pure logic
// ─────────────────────────────────────────────────────────────────────────────

describe('isDateConflict', () => {
  it('returns no conflict when reservation list is empty', () => {
    const result = isDateConflict('2026-04-20', undefined, undefined, []);
    expect(result.conflict).toBeNull();
    expect(result.warning).toBeNull();
  });

  it('returns no conflict when no reservation matches the given date', () => {
    const r = reservation({ date: '2026-04-21', status: 'approved' });
    expect(isDateConflict('2026-04-20', undefined, undefined, [r]).conflict).toBeNull();
  });

  // All-day (no times) conflicts
  it('blocks all-day request when another all-day reservation exists (approved)', () => {
    const r = reservation({ date: '2026-04-20', requestedBy: 'Bob', status: 'approved' });
    const { conflict } = isDateConflict('2026-04-20', undefined, undefined, [r]);
    expect(conflict).toMatch(/Bob/i);
    expect(conflict).toMatch(/reserved/i);
  });

  it('blocks all-day request when a pending reservation exists', () => {
    const r = reservation({ date: '2026-04-20', requestedBy: 'Carol', status: 'pending' });
    const { conflict } = isDateConflict('2026-04-20', undefined, undefined, [r]);
    expect(conflict).toMatch(/Carol/i);
    expect(conflict).toMatch(/pending/i);
  });

  // Time-aware: overlapping slots
  it('blocks when new slot overlaps existing timed reservation', () => {
    const r = reservation({
      date: '2026-04-20',
      requestedBy: 'Bob',
      status: 'approved',
      startTime: '09:00',
      endTime: '11:00',
    });
    const { conflict } = isDateConflict('2026-04-20', '10:00', '12:00', [r]);
    expect(conflict).toMatch(/Overlaps/i);
  });

  it('allows non-overlapping timed slots on the same day', () => {
    const r = reservation({
      date: '2026-04-20',
      requestedBy: 'Bob',
      status: 'approved',
      startTime: '09:00',
      endTime: '11:00',
    });
    const { conflict } = isDateConflict('2026-04-20', '13:00', '14:00', [r]);
    expect(conflict).toBeNull();
  });

  // Time-aware: gap warnings
  it('warns when gap between slots is <= 60 minutes', () => {
    const r = reservation({
      date: '2026-04-20',
      requestedBy: 'Bob',
      status: 'approved',
      startTime: '09:00',
      endTime: '10:00',
    });
    const { conflict, warning } = isDateConflict('2026-04-20', '10:30', '11:30', [r]);
    expect(conflict).toBeNull();
    expect(warning).not.toBeNull();
  });

  it('warns more strongly when gap is <= 15 minutes', () => {
    const r = reservation({
      date: '2026-04-20',
      requestedBy: 'Bob',
      status: 'approved',
      startTime: '09:00',
      endTime: '10:00',
    });
    const { conflict, warning } = isDateConflict('2026-04-20', '10:10', '11:00', [r]);
    expect(conflict).toBeNull();
    expect(warning).toMatch(/tight/i);
  });

  // Timed-vs-all-day: hard conflict in both directions
  it('blocks timed request against an all-day reservation (hard conflict)', () => {
    const r = reservation({ date: '2026-04-20', requestedBy: 'Alice', status: 'approved' });
    const { conflict } = isDateConflict('2026-04-20', '09:00', '10:00', [r]);
    expect(conflict).not.toBeNull();
  });

  it('blocks all-day request against a timed reservation (hard conflict)', () => {
    const r = reservation({
      date: '2026-04-20',
      requestedBy: 'Alice',
      status: 'approved',
      startTime: '09:00',
      endTime: '11:00',
    });
    const { conflict } = isDateConflict('2026-04-20', undefined, undefined, [r]);
    expect(conflict).not.toBeNull();
  });

  // One-sided time inputs: form is mid-entry — must never block
  it('does not conflict when only startTime is provided (endTime still empty)', () => {
    const r = reservation({
      date: '2026-04-20',
      requestedBy: 'Bob',
      status: 'approved',
      startTime: '09:00',
      endTime: '11:00',
    });
    const { conflict, warning } = isDateConflict('2026-04-20', '10:00', undefined, [r]);
    expect(conflict).toBeNull();
    expect(warning).toBeNull();
  });

  it('does not conflict when only endTime is provided (startTime still empty)', () => {
    const r = reservation({
      date: '2026-04-20',
      requestedBy: 'Bob',
      status: 'approved',
      startTime: '09:00',
      endTime: '11:00',
    });
    const { conflict, warning } = isDateConflict('2026-04-20', undefined, '12:00', [r]);
    expect(conflict).toBeNull();
    expect(warning).toBeNull();
  });

  it('conflict takes precedence over warning when multiple reservations exist', () => {
    // r1 would produce a gap warning (30 min gap), r2 overlaps → conflict must win
    const r1 = reservation({
      id: 'r1',
      date: '2026-04-20',
      requestedBy: 'Bob',
      status: 'approved',
      startTime: '08:00',
      endTime: '09:00',
    });
    const r2 = reservation({
      id: 'r2',
      date: '2026-04-20',
      requestedBy: 'Carol',
      status: 'approved',
      startTime: '10:00',
      endTime: '12:00',
    });
    // New slot: 09:30–11:00 — 30 min gap after r1 (warning), overlaps r2 (conflict)
    const { conflict, warning } = isDateConflict('2026-04-20', '09:30', '11:00', [r1, r2]);
    expect(conflict).not.toBeNull();
    expect(warning).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 1b. isReservationPastDue
// ─────────────────────────────────────────────────────────────────────────────

describe('isReservationPastDue', () => {
  it('returns true when the reservation date is in the past', () => {
    const now = new Date('2026-04-20T12:00:00');
    expect(isReservationPastDue('2020-01-01', undefined, now)).toBe(true);
  });

  it('returns false when the reservation date is in the future', () => {
    const now = new Date('2026-04-20T12:00:00');
    expect(isReservationPastDue('2099-01-01', undefined, now)).toBe(false);
  });

  it('returns true for an all-day request once its date is today', () => {
    const now = new Date('2026-04-20T00:01:00');
    expect(isReservationPastDue('2026-04-20', undefined, now)).toBe(true);
  });

  it('returns false for today when the start time has not arrived yet', () => {
    const now = new Date('2026-04-20T08:00:00');
    expect(isReservationPastDue('2026-04-20', '09:00', now)).toBe(false);
  });

  it('returns true for today once the start time has passed', () => {
    const now = new Date('2026-04-20T09:30:00');
    expect(isReservationPastDue('2026-04-20', '09:00', now)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 1c. isVoteChangeLocked
// ─────────────────────────────────────────────────────────────────────────────

describe('isVoteChangeLocked', () => {
  it('returns false more than 30 minutes before the start time', () => {
    const now = new Date('2026-04-20T08:00:00');
    expect(isVoteChangeLocked('2026-04-20', '09:00', now)).toBe(false);
  });

  it('returns true within 30 minutes of the start time', () => {
    const now = new Date('2026-04-20T08:35:00');
    expect(isVoteChangeLocked('2026-04-20', '09:00', now)).toBe(true);
  });

  it('returns true once the start time itself has passed', () => {
    const now = new Date('2026-04-20T09:30:00');
    expect(isVoteChangeLocked('2026-04-20', '09:00', now)).toBe(true);
  });

  it('returns true for a past date', () => {
    const now = new Date('2026-04-20T12:00:00');
    expect(isVoteChangeLocked('2020-01-01', '09:00', now)).toBe(true);
  });

  it('returns true when the lock window crosses midnight into the previous day', () => {
    // Reservation starts at 00:10 on 2026-04-20; the 30-min lock window
    // begins at 23:40 on 2026-04-19.
    const now = new Date('2026-04-19T23:40:00');
    expect(isVoteChangeLocked('2026-04-20', '00:10', now)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. claim
// ─────────────────────────────────────────────────────────────────────────────

describe('parkingStore — claim', () => {
  it('throws when another user already has an active session (local state check)', async () => {
    // Store uses already-loaded realtime state — no extra DB round-trip
    useParkingStore.setState({ current: { id: 'ps1', occupant: 'Bob', startTime: '09:00' } });

    await expect(
      useParkingStore.getState().claim('uuid-alice', 'Alice', 'house-1')
    ).rejects.toThrow('Parking spot is already taken');

    // State should be unchanged — Bob's session still active
    expect(useParkingStore.getState().current).toMatchObject({ id: 'ps1', occupant: 'Bob' });
  });

  it('throws when the DB insert fails', async () => {
    mockFrom.mockReturnValue(fail('unique constraint')); // insert fails

    await expect(
      useParkingStore.getState().claim('uuid-alice', 'Alice', 'house-1')
    ).rejects.toThrow('Could not claim the parking spot. Please try again.');

    expect(useParkingStore.getState().current).toBeNull();
  });

  it('sets current session state on successful claim', async () => {
    mockFrom.mockReturnValue(ok({ id: 'ps2', occupant: 'uuid-alice', start_time: '09:00' })); // insert

    await useParkingStore.getState().claim('uuid-alice', 'Alice', 'house-1');

    expect(useParkingStore.getState().current).toMatchObject({
      id: 'ps2',
      occupant: 'uuid-alice',
    });
  });

  it('throws when name is empty string (profile not loaded guard)', async () => {
    // Guard added: name.trim() === '' throws before any DB call.
    await expect(useParkingStore.getState().claim('', '', 'house-1')).rejects.toThrow(
      'User ID is required to claim parking'
    );

    expect(mockFrom).not.toHaveBeenCalled();
    expect(useParkingStore.getState().current).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. release
// ─────────────────────────────────────────────────────────────────────────────

describe('parkingStore — release', () => {
  it('is a no-op when there is no active session', async () => {
    useParkingStore.setState({ current: null });
    await expect(useParkingStore.getState().release('house-1')).resolves.toBeUndefined();
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('throws when the DB update fails', async () => {
    useParkingStore.setState({ current: { id: 'ps1', occupant: 'Alice', startTime: '09:00' } });
    mockFrom.mockReturnValue(fail('connection lost'));

    await expect(useParkingStore.getState().release('house-1')).rejects.toThrow(
      'Could not release the parking spot. Please try again.'
    );

    // Session should still be set — no rollback because release throws before set({ current: null })
    expect(useParkingStore.getState().current).not.toBeNull();
  });

  it('clears current session on successful release', async () => {
    useParkingStore.setState({ current: { id: 'ps1', occupant: 'Alice', startTime: '09:00' } });
    mockFrom.mockReturnValue(ok([{ id: 'ps1' }])); // update returns the affected row

    await useParkingStore.getState().release('house-1');

    expect(useParkingStore.getState().current).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. addReservation
// ─────────────────────────────────────────────────────────────────────────────

describe('parkingStore — addReservation', () => {
  const baseRow = {
    id: 'r2',
    requested_by: 'uuid-alice',
    date: '2026-04-20',
    start_time: null,
    end_time: null,
    note: '',
    status: 'pending',
    created_at: '2026-04-18T11:00:00Z',
  };

  it('adds reservation to store state on success (happy path)', async () => {
    useParkingStore.setState({ reservations: [] });
    mockFrom.mockReturnValue(ok(baseRow));

    const id = await useParkingStore
      .getState()
      .addReservation(
        { requestedBy: 'uuid-alice', date: '2026-04-20', note: '' },
        'Alice',
        'house-1'
      );

    expect(id).toBe('r2');
    expect(useParkingStore.getState().reservations).toContainEqual(
      expect.objectContaining({ id: 'r2', date: '2026-04-20', status: 'pending' })
    );
  });

  it('maps timed start/end fields correctly', async () => {
    useParkingStore.setState({ reservations: [] });
    const timedRow = {
      ...baseRow,
      id: 'r3',
      start_time: '09:00',
      end_time: '11:00',
      note: 'dentist',
    };
    const chain = ok(timedRow);
    mockFrom.mockReturnValue(chain);

    await useParkingStore.getState().addReservation(
      {
        requestedBy: 'uuid-alice',
        date: '2026-04-20',
        startTime: '09:00',
        endTime: '11:00',
        note: 'dentist',
      },
      'Alice',
      'house-1'
    );

    // Read-path: camelCase fields mapped correctly in store state
    expect(useParkingStore.getState().reservations[0]).toMatchObject({
      startTime: '09:00',
      endTime: '11:00',
      note: 'dentist',
    });

    // Write-path: snake_case fields sent to DB
    expect(chain.insert as jest.Mock).toHaveBeenCalledWith(
      expect.objectContaining({ start_time: '09:00', end_time: '11:00' })
    );
  });

  it('throws generic message when DB insert fails', async () => {
    useParkingStore.setState({ reservations: [] });
    mockFrom.mockReturnValue(fail('DB error'));

    await expect(
      useParkingStore
        .getState()
        .addReservation(
          { requestedBy: 'uuid-alice', date: '2026-04-20', note: '' },
          'Alice',
          'house-1'
        )
    ).rejects.toThrow('Could not save the reservation. Please try again.');

    expect(useParkingStore.getState().reservations).toHaveLength(0);
  });

  it('throws when houseId is empty', async () => {
    await expect(
      useParkingStore
        .getState()
        .addReservation({ requestedBy: 'uuid-alice', date: '2026-04-20', note: '' }, 'Alice', '')
    ).rejects.toThrow(/profile loads/i);
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('resolves and saves reservation even when notifyHousemates rejects', async () => {
    useParkingStore.setState({ reservations: [] });
    const notifyRow = { ...baseRow, id: 'r4', date: '2026-04-26' };
    mockFrom.mockReturnValue(ok(notifyRow));
    const { notifyHousemates: notifyMock } = jest.requireMock('@lib/notifyHousemates') as {
      notifyHousemates: jest.Mock;
    };
    notifyMock.mockRejectedValueOnce(new Error('push failed'));

    const id = await useParkingStore
      .getState()
      .addReservation(
        { requestedBy: 'uuid-alice', date: '2026-04-26', note: '' },
        'Alice',
        'house-1'
      );

    expect(id).toBe('r4');
    expect(useParkingStore.getState().reservations).toContainEqual(
      expect.objectContaining({ id: 'r4', status: 'pending' })
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. checkReservationAutoApply
// ─────────────────────────────────────────────────────────────────────────────

describe('overnight reservations', () => {
  const overnight = reservation({
    requestedBy: 'ido',
    status: 'approved',
    date: '2026-04-20',
    startTime: '22:00',
    endTime: '08:00',
  });

  it.each([
    ['the same evening', '2026-04-20', '21:00', '23:00'],
    ['the next morning', '2026-04-21', '07:00', '09:00'],
    ['all of the next day', '2026-04-21', undefined, undefined],
  ])('clashes with a request for %s', (_label, date, start, end) => {
    expect(isDateConflict(date, start, end, [overnight]).conflict).not.toBeNull();
  });

  it('blocks a new overnight request that runs into the next morning', () => {
    const morning = reservation({
      status: 'approved',
      date: '2026-04-21',
      startTime: '07:00',
      endTime: '09:00',
    });
    expect(isDateConflict('2026-04-20', '22:00', '08:00', [morning]).conflict).toMatch(/Overlaps/);
    expect(isDateConflict('2026-04-20', '22:00', '06:30', [morning])).toEqual({
      conflict: null,
      warning: expect.stringContaining('30 min'),
    });
  });

  it('allows the next day once the overnight slot is over', () => {
    expect(isDateConflict('2026-04-21', '10:00', '12:00', [overnight])).toEqual({
      conflict: null,
      warning: null,
    });
    expect(isDateConflict('2026-04-20', '09:00', '12:00', [overnight]).conflict).toBeNull();
  });

  it('still holds the spot the next morning, and frees it after the end time', () => {
    const at = (d: number, h: number): Date => new Date(2026, 3, d, h, 0);
    const other = { id: 's', occupant: 'lior', startTime: at(20, 12).toISOString() };
    const holder = { id: 's', occupant: 'ido', startTime: at(20, 22).toISOString() };

    expect(findBlockedReservation(other, [overnight], at(21, 7))).toBe(overnight);
    expect(findBlockedReservation(other, [overnight], at(21, 8))).toBeNull();
    expect(findEndedReservation(holder, [overnight], at(21, 7))).toBeNull();
    expect(findEndedReservation(holder, [overnight], at(21, 8))).toBe(overnight);
  });
});

describe('reservations over several days', () => {
  // Ido has the spot Mon 20 Apr 18:00 to Thu 23 Apr 09:00.
  const trip = reservation({
    requestedBy: 'ido',
    status: 'approved',
    date: '2026-04-20',
    startTime: '18:00',
    endTime: '09:00',
    endDate: '2026-04-23',
  });

  it.each([
    ['a middle day', '2026-04-22', '10:00', '12:00'],
    ['all of a middle day', '2026-04-21', undefined, undefined],
    ['the last morning', '2026-04-23', '08:00', '10:00'],
  ])('clashes with a request for %s', (_label, date, start, end) => {
    expect(isDateConflict(date, start, end, [trip]).conflict).not.toBeNull();
  });

  it('allows the last day once the booking is over', () => {
    expect(isDateConflict('2026-04-23', '10:00', '12:00', [trip]).conflict).toBeNull();
    expect(isDateConflict('2026-04-24', undefined, undefined, [trip]).conflict).toBeNull();
  });

  it('checks a new booking over several days against slots on its middle days', () => {
    const later = reservation({
      status: 'pending',
      date: '2026-04-27',
      startTime: '10:00',
      endTime: '11:00',
    });
    expect(
      isDateConflict('2026-04-25', '12:00', '12:00', [later], undefined, '2026-04-28').conflict
    ).toMatch(/Overlaps/);
    expect(
      isDateConflict('2026-04-25', undefined, undefined, [later], undefined, '2026-04-26').conflict
    ).toBeNull();
  });

  it('holds the spot on every day of the booking', () => {
    const at = (d: number, h: number): Date => new Date(2026, 3, d, h, 0);
    const other = { id: 's', occupant: 'lior', startTime: at(20, 12).toISOString() };
    expect(findBlockedReservation(other, [trip], at(22, 3))).toBe(trip);
    expect(findBlockedReservation(other, [trip], at(23, 9))).toBeNull();
  });
});

describe('findEndedReservation', () => {
  const now = new Date(2026, 9, 31, 19, 30);
  const parkedAt = (d: number, h: number): string => new Date(2026, 9, d, h, 0).toISOString();
  const slot = reservation({
    status: 'approved',
    requestedBy: 'ido',
    date: '2026-10-31',
    startTime: '13:00',
    endTime: '19:00',
  });

  it('finds the slot when the holder parked before it ended and it is over', () => {
    const current = { id: 's', occupant: 'ido', startTime: parkedAt(30, 13) };
    expect(findEndedReservation(current, [slot], now)).toBe(slot);
  });

  it('ignores a slot that is still running', () => {
    const current = { id: 's', occupant: 'ido', startTime: parkedAt(31, 13) };
    expect(findEndedReservation(current, [slot], new Date(2026, 9, 31, 18, 0))).toBeNull();
  });

  it('leaves a fresh claim made after the slot ended', () => {
    const current = {
      id: 's',
      occupant: 'ido',
      startTime: new Date(2026, 9, 31, 19, 10).toISOString(),
    };
    expect(findEndedReservation(current, [slot], now)).toBeNull();
  });

  it('ignores someone else parked in the spot', () => {
    const current = { id: 's', occupant: 'lior', startTime: parkedAt(31, 12) };
    expect(findEndedReservation(current, [slot], now)).toBeNull();
  });

  it("keeps the spot while another of the holder's slots is running", () => {
    const next = reservation({
      id: 'r2',
      status: 'approved',
      requestedBy: 'ido',
      date: '2026-10-31',
      startTime: '19:00',
      endTime: '22:00',
    });
    const current = { id: 's', occupant: 'ido', startTime: parkedAt(31, 13) };
    expect(findEndedReservation(current, [slot, next], now)).toBeNull();
  });

  it('treats an all-day slot as ending at midnight', () => {
    const allDay = reservation({ status: 'approved', requestedBy: 'ido', date: '2026-10-30' });
    const current = { id: 's', occupant: 'ido', startTime: parkedAt(30, 9) };
    expect(findEndedReservation(current, [allDay], now)).toBe(allDay);
  });
});

describe('parkingStore — checkReservationAutoApply', () => {
  it("frees the spot when the holder's slot has ended", async () => {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const yStr = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
    const parked = new Date(yesterday);
    parked.setHours(0, 0, 0, 0);
    useParkingStore.setState({
      current: { id: 'ps1', occupant: 'Alice', startTime: parked.toISOString() },
      reservations: [reservation({ status: 'approved', date: yStr, autoClaimed: true })],
    });
    mockFrom.mockReturnValueOnce(ok([{ id: 'ps1' }]));

    await useParkingStore.getState().checkReservationAutoApply('house-1');

    expect(mockFrom).toHaveBeenCalledWith('parking_sessions');
    expect(useParkingStore.getState().current).toBeNull();
  });

  it('does nothing when a session is already active locally', async () => {
    useParkingStore.setState({
      current: { id: 'ps1', occupant: 'Alice', startTime: '08:00' },
      reservations: [reservation({ status: 'approved', date: '2026-04-18' })],
    });

    await useParkingStore.getState().checkReservationAutoApply('house-1');

    // No DB calls — short-circuits at the `if (dueReservation && !current)` check
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('does nothing when there are no approved or pending reservations for today', async () => {
    useParkingStore.setState({
      current: null,
      reservations: [reservation({ status: 'rejected', date: localDateStr() })],
    });

    await useParkingStore.getState().checkReservationAutoApply('house-1');

    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('auto-resolves a past-due pending reservation by vote tally', async () => {
    const todayStr = localDateStr();
    useParkingStore.setState({
      current: null,
      reservations: [
        reservation({
          id: 'r-pending',
          requestedBy: 'requester',
          status: 'pending',
          date: todayStr,
          startTime: '00:00',
          endTime: undefined,
          votes: [{ userId: 'u1', vote: 'approve' }],
        }),
      ],
    });

    mockFrom
      .mockReturnValueOnce(ok([{ user_id: 'requester' }, { user_id: 'u1' }, { user_id: 'u2' }])) // house_members
      .mockReturnValueOnce(ok([{ reservation_id: 'r-pending', user_id: 'u1', vote: 'approve' }])) // server votes
      .mockReturnValueOnce(ok([{ id: 'r-pending' }])) // update to approved
      .mockReturnValueOnce(ok(null)) // active session check
      .mockReturnValueOnce(ok({ id: 'ps-new', occupant: 'requester', start_time: '00:00' })); // insert session

    await useParkingStore.getState().checkReservationAutoApply('house-1');

    expect(useParkingStore.getState().reservations[0].status).toBe('approved');
    expect(useParkingStore.getState().current).toMatchObject({ occupant: 'requester' });
  });

  it('auto-rejects a past-due pending reservation when rejects outnumber approves', async () => {
    const todayStr = localDateStr();
    useParkingStore.setState({
      current: null,
      reservations: [
        reservation({
          id: 'r-pending',
          requestedBy: 'requester',
          status: 'pending',
          date: todayStr,
          startTime: '00:00',
          votes: [{ userId: 'u1', vote: 'reject' }],
        }),
      ],
    });

    mockFrom
      .mockReturnValueOnce(ok([{ user_id: 'requester' }, { user_id: 'u1' }, { user_id: 'u2' }])) // house_members
      .mockReturnValueOnce(ok([{ reservation_id: 'r-pending', user_id: 'u1', vote: 'reject' }])) // server votes
      .mockReturnValueOnce(ok([{ id: 'r-pending' }])); // update to rejected

    await useParkingStore.getState().checkReservationAutoApply('house-1');

    expect(useParkingStore.getState().reservations[0].status).toBe('rejected');
    expect(useParkingStore.getState().current).toBeNull();
  });

  it('finalizes an upcoming pending reservation that already has enough votes', async () => {
    useParkingStore.setState({
      current: null,
      reservations: [
        reservation({
          id: 'r-upcoming',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(3),
          votes: [{ userId: 'u1', vote: 'approve' }],
        }),
      ],
    });

    mockFrom
      .mockReturnValueOnce(ok([{ user_id: 'requester' }, { user_id: 'u1' }, { user_id: 'u2' }])) // house_members
      .mockReturnValueOnce(ok([{ reservation_id: 'r-upcoming', user_id: 'u1', vote: 'approve' }])) // server votes
      .mockReturnValueOnce(ok([{ id: 'r-upcoming' }])); // update to approved

    await useParkingStore.getState().checkReservationAutoApply('house-1');

    expect(useParkingStore.getState().reservations[0].status).toBe('approved');
  });

  it('leaves an upcoming pending reservation alone while the vote is still open', async () => {
    useParkingStore.setState({
      current: null,
      reservations: [
        reservation({
          id: 'r-upcoming',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(3),
          votes: [],
        }),
      ],
    });

    mockFrom
      .mockReturnValueOnce(ok([{ user_id: 'requester' }, { user_id: 'u1' }, { user_id: 'u2' }])) // house_members
      .mockReturnValueOnce(ok([])); // server votes

    await useParkingStore.getState().checkReservationAutoApply('house-1');

    expect(useParkingStore.getState().reservations[0].status).toBe('pending');
    expect(mockFrom).toHaveBeenCalledTimes(2); // no status update
  });

  it('aborts auto-claim when server confirms an active session already exists', async () => {
    const todayStr = localDateStr();
    useParkingStore.setState({
      current: null,
      reservations: [
        reservation({ status: 'approved', date: todayStr, startTime: '00:00', endTime: '23:59' }),
      ],
    });

    // Server says there IS already an active session (another user claimed since load)
    mockFrom.mockReturnValue(ok({ id: 'ps-other' }));

    await useParkingStore.getState().checkReservationAutoApply('house-1');

    // Should not have called insert
    expect(useParkingStore.getState().current).toBeNull();
  });

  it('auto-claims parking when reservation is due and spot is free', async () => {
    const todayStr = localDateStr();
    useParkingStore.setState({
      current: null,
      reservations: [
        reservation({
          status: 'approved',
          date: todayStr,
          startTime: '00:00',
          endTime: '23:59',
          requestedBy: 'Carol',
        }),
      ],
    });

    mockFrom
      .mockReturnValueOnce(ok(null)) // server check: no active session
      .mockReturnValueOnce(ok({ id: 'ps-new', occupant: 'Carol', start_time: '00:00' })); // insert

    await useParkingStore.getState().checkReservationAutoApply('house-1');

    expect(useParkingStore.getState().current).toMatchObject({ occupant: 'Carol' });
  });
});

describe('parkingStore — checkReservationAutoApply hands the spot over once', () => {
  const runningSlot = (overrides: Partial<ParkingReservation> = {}): ParkingReservation =>
    reservation({
      id: 'r-slot',
      requestedBy: 'ido',
      status: 'approved',
      date: localDateStr(),
      startTime: '00:00',
      endTime: '23:59',
      ...overrides,
    });

  it('claims the free spot for the holder and records it', async () => {
    useParkingStore.setState({ current: null, reservations: [runningSlot()] });
    mockFrom
      .mockReturnValueOnce(ok(null)) // no active session on the server
      .mockReturnValueOnce(ok({ id: 'ps-new', occupant: 'ido', start_time: '00:00' })) // insert
      .mockReturnValueOnce(ok()); // auto_claimed = true

    await useParkingStore.getState().checkReservationAutoApply('house-1');

    const s = useParkingStore.getState();
    expect(s.current).toMatchObject({ occupant: 'ido' });
    expect(s.reservations[0].autoClaimed).toBe(true);
    expect(mockFrom).toHaveBeenNthCalledWith(3, 'parking_reservations');
  });

  it('does not grab the spot back after the holder already had it', async () => {
    useParkingStore.setState({ current: null, reservations: [runningSlot({ autoClaimed: true })] });

    await useParkingStore.getState().checkReservationAutoApply('house-1');

    expect(useParkingStore.getState().current).toBeNull();
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('records it when the holder is already parked', async () => {
    useParkingStore.setState({
      current: { id: 'ps1', occupant: 'ido', startTime: '00:00' },
      reservations: [runningSlot()],
    });
    mockFrom.mockReturnValueOnce(ok());

    await useParkingStore.getState().checkReservationAutoApply('house-1');

    expect(useParkingStore.getState().reservations[0].autoClaimed).toBe(true);
    expect(mockFrom).toHaveBeenCalledTimes(1);
  });

  it('leaves a housemate parked there alone until they free the spot', async () => {
    useParkingStore.setState({
      current: { id: 'ps1', occupant: 'lior', startTime: '00:00' },
      reservations: [runningSlot()],
    });

    await useParkingStore.getState().checkReservationAutoApply('house-1');

    expect(useParkingStore.getState().current).toMatchObject({ occupant: 'lior' });
    expect(useParkingStore.getState().reservations[0].autoClaimed).toBeFalsy();
    expect(mockFrom).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. voteOnReservation
// ─────────────────────────────────────────────────────────────────────────────

describe('parkingStore — voteOnReservation', () => {
  it('keeps a request pending after one reject while two other voters have not voted', async () => {
    useParkingStore.setState({
      reservations: [
        reservation({
          id: 'r1',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(7),
        }),
      ],
    });
    mockFrom
      .mockReturnValueOnce(ok())
      .mockReturnValueOnce(ok([{ user_id: 'u1', vote: 'reject' }]))
      .mockReturnValueOnce(
        ok([{ user_id: 'requester' }, { user_id: 'u1' }, { user_id: 'u2' }, { user_id: 'u3' }])
      );

    const status = await useParkingStore.getState().voteOnReservation('r1', 'reject', 'house-1');

    expect(status).toBe('pending');
    expect(useParkingStore.getState().reservations[0]).toMatchObject({
      status: 'pending',
      votes: [{ userId: 'u1', vote: 'reject' }],
    });
    expect(mockFrom).toHaveBeenCalledTimes(3);

    const { notifyHousemates: notifyMock } = jest.requireMock('@lib/notifyHousemates') as {
      notifyHousemates: jest.Mock;
    };
    expect(notifyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        includeUserIds: ['u2', 'u3'],
        copyKey: 'parking_voted',
        notificationType: 'parking_reservation',
      })
    );
    expect(notifyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        includeUserIds: ['requester'],
        copyKey: 'parking_vote_progress',
        notificationType: 'parking_reservation',
      })
    );
  });

  it('sends approved notification only to the requester', async () => {
    useParkingStore.setState({
      reservations: [
        reservation({
          id: 'r1',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(7),
        }),
      ],
    });
    mockFrom
      .mockReturnValueOnce(ok())
      .mockReturnValueOnce(
        ok([
          { user_id: 'u1', vote: 'approve' },
          { user_id: 'u2', vote: 'reject' },
          { user_id: 'u3', vote: 'approve' },
        ])
      )
      .mockReturnValueOnce(
        ok([{ user_id: 'requester' }, { user_id: 'u1' }, { user_id: 'u2' }, { user_id: 'u3' }])
      )
      .mockReturnValueOnce(ok([{ id: 'r1' }]));

    const status = await useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1');

    expect(status).toBe('approved');
    expect(useParkingStore.getState().reservations[0].status).toBe('approved');

    const { notifyHousemates: notifyMock } = jest.requireMock('@lib/notifyHousemates') as {
      notifyHousemates: jest.Mock;
    };
    expect(notifyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        includeUserIds: ['requester'],
        copyKey: 'parking_approved',
      })
    );
    expect(notifyMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ copyKey: 'parking_voted' })
    );
  });

  it('approves as soon as one of two voters approves (half is enough)', async () => {
    useParkingStore.setState({
      reservations: [
        reservation({
          id: 'r1',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(7),
        }),
      ],
    });
    mockFrom
      .mockReturnValueOnce(ok())
      .mockReturnValueOnce(ok([{ user_id: 'u1', vote: 'approve' }]))
      .mockReturnValueOnce(ok([{ user_id: 'requester' }, { user_id: 'u1' }, { user_id: 'u2' }]))
      .mockReturnValueOnce(ok([{ id: 'r1' }]));

    const status = await useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1');

    expect(status).toBe('approved');
    expect(useParkingStore.getState().reservations[0].status).toBe('approved');
  });

  it('sends rejected notification only to the requester', async () => {
    useParkingStore.setState({
      reservations: [
        reservation({
          id: 'r1',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(7),
        }),
      ],
    });
    mockFrom
      .mockReturnValueOnce(ok())
      .mockReturnValueOnce(
        ok([
          { user_id: 'u1', vote: 'reject' },
          { user_id: 'u2', vote: 'reject' },
        ])
      )
      .mockReturnValueOnce(ok([{ user_id: 'requester' }, { user_id: 'u1' }, { user_id: 'u2' }]))
      .mockReturnValueOnce(ok([{ id: 'r1' }]));

    const status = await useParkingStore.getState().voteOnReservation('r1', 'reject', 'house-1');

    expect(status).toBe('rejected');

    const { notifyHousemates: notifyMock } = jest.requireMock('@lib/notifyHousemates') as {
      notifyHousemates: jest.Mock;
    };
    expect(notifyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        includeUserIds: ['requester'],
        copyKey: 'parking_rejected',
      })
    );
  });

  it('throws when upsert fails', async () => {
    useParkingStore.setState({
      reservations: [reservation({ id: 'r1', status: 'pending', date: futureDateStr(7) })],
    });
    mockFrom.mockReturnValue(fail('permission denied'));

    await expect(
      useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1')
    ).rejects.toThrow('Could not save your vote. Please try again.');
  });

  it('throws when the reservation is past its due time', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-04-20T09:30:00'));
    try {
      useParkingStore.setState({
        reservations: [
          reservation({
            id: 'r1',
            requestedBy: 'requester',
            status: 'pending',
            date: '2026-04-20',
            startTime: '09:00',
          }),
        ],
      });

      await expect(
        useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1')
      ).rejects.toThrow('Voting has closed for this reservation');
      expect(mockFrom).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('throws when the current user already voted and the change-lock window has started', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-04-20T08:35:00'));
    try {
      useParkingStore.setState({
        reservations: [
          reservation({
            id: 'r1',
            requestedBy: 'requester',
            status: 'pending',
            date: '2026-04-20',
            startTime: '09:00',
            votes: [{ userId: 'u1', vote: 'approve' }],
          }),
        ],
      });

      await expect(
        useParkingStore.getState().voteOnReservation('r1', 'reject', 'house-1')
      ).rejects.toThrow('Your vote is locked in — the deadline is approaching');
      expect(mockFrom).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('allows a non-voter to cast an initial vote during the change-lock window', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-04-20T08:35:00'));
    try {
      useParkingStore.setState({
        reservations: [
          reservation({
            id: 'r1',
            requestedBy: 'requester',
            status: 'pending',
            date: '2026-04-20',
            startTime: '09:00',
            votes: [],
          }),
        ],
      });
      mockFrom
        .mockReturnValueOnce(ok())
        .mockReturnValueOnce(ok([{ user_id: 'u1', vote: 'approve' }]))
        .mockReturnValueOnce(
          ok([{ user_id: 'requester' }, { user_id: 'u1' }, { user_id: 'u2' }, { user_id: 'u3' }])
        );

      const status = await useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1');

      expect(status).toBe('pending');
      expect(mockFrom).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows the vote at once, before the server answers', async () => {
    useParkingStore.setState({
      reservations: [
        reservation({
          id: 'r1',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(7),
        }),
      ],
    });
    let release: (r: { data: null; error: null }) => void = () => {};
    const slowUpsert = new Promise<{ data: null; error: null }>((r) => {
      release = r;
    });
    mockFrom
      .mockReturnValueOnce({ upsert: (): Promise<unknown> => slowUpsert })
      .mockReturnValueOnce(ok([{ user_id: 'u1', vote: 'approve' }]))
      .mockReturnValueOnce(
        ok([{ user_id: 'requester' }, { user_id: 'u1' }, { user_id: 'u2' }, { user_id: 'u3' }])
      );

    const voting = useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1');
    await Promise.resolve();
    await Promise.resolve();
    expect(useParkingStore.getState().reservations[0].votes).toEqual([
      { userId: 'u1', vote: 'approve' },
    ]);

    release({ data: null, error: null });
    await expect(voting).resolves.toBe('pending');
  });

  it('keeps a vote that is still saving when a load ran before the save landed', async () => {
    useAuthStore.setState({ houseId: 'house-1' });
    useParkingStore.setState({
      reservations: [
        reservation({
          id: 'r1',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(7),
        }),
      ],
    });
    let release: (r: { data: null; error: null }) => void = () => {};
    const slowUpsert = new Promise<{ data: null; error: null }>((r) => {
      release = r;
    });
    mockFrom.mockReturnValue(ok([]));
    mockFrom
      .mockReturnValueOnce({ upsert: (): Promise<unknown> => slowUpsert })
      .mockReturnValueOnce(ok([])) // the load: sessions
      .mockReturnValueOnce(
        ok([
          {
            id: 'r1',
            requested_by: 'requester',
            date: futureDateStr(7),
            start_time: null,
            end_time: null,
            note: '',
            status: 'pending',
            created_at: '2026-12-21T08:00:00Z',
            // The server has u2's vote but not yet ours.
            parking_reservation_votes: [{ user_id: 'u2', vote: 'reject' }],
          },
        ])
      );

    const voting = useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1');
    for (let i = 0; i < 4; i++) await Promise.resolve();
    await useParkingStore.getState().load('house-1');

    expect(useParkingStore.getState().reservations[0].votes).toEqual([
      { userId: 'u2', vote: 'reject' },
      { userId: 'u1', vote: 'approve' },
    ]);

    mockFrom
      .mockReturnValueOnce(
        ok([
          { user_id: 'u2', vote: 'reject' },
          { user_id: 'u1', vote: 'approve' },
        ])
      )
      .mockReturnValueOnce(
        ok([{ user_id: 'requester' }, { user_id: 'u1' }, { user_id: 'u2' }, { user_id: 'u3' }])
      );
    release({ data: null, error: null });
    await voting;
  });

  it('puts a saved vote back on screen if a load dropped it while it was saving', async () => {
    useParkingStore.setState({
      reservations: [
        reservation({
          id: 'r1',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(7),
        }),
      ],
    });
    let release: (r: { data: null; error: null }) => void = () => {};
    const slowUpsert = new Promise<{ data: null; error: null }>((r) => {
      release = r;
    });
    mockFrom
      .mockReturnValueOnce({ upsert: (): Promise<unknown> => slowUpsert })
      .mockReturnValueOnce(ok([{ user_id: 'u1', vote: 'approve' }]))
      .mockReturnValueOnce(
        ok([{ user_id: 'requester' }, { user_id: 'u1' }, { user_id: 'u2' }, { user_id: 'u3' }])
      );

    const voting = useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1');
    for (let i = 0; i < 4; i++) await Promise.resolve();
    // A load whose query ran before the save landed shows no vote from us.
    useParkingStore.setState({
      reservations: useParkingStore.getState().reservations.map((r) => ({ ...r, votes: [] })),
    });

    release({ data: null, error: null });
    await expect(voting).resolves.toBe('pending');
    expect(useParkingStore.getState().reservations[0].votes).toEqual([
      { userId: 'u1', vote: 'approve' },
    ]);
  });

  it('keeps a saved vote when a load that started before the save lands after it', async () => {
    useAuthStore.setState({ houseId: 'house-1' });
    useParkingStore.setState({
      reservations: [
        reservation({
          id: 'r1',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(7),
        }),
      ],
    });
    const serverRow = (votes: { user_id: string; vote: string }[]): Record<string, unknown> => ({
      id: 'r1',
      requested_by: 'requester',
      date: futureDateStr(7),
      start_time: null,
      end_time: null,
      note: '',
      status: 'pending',
      created_at: '2026-12-21T08:00:00Z',
      parking_reservation_votes: votes,
    });
    let releaseUpsert: (r: { data: null; error: null }) => void = () => {};
    const slowUpsert = new Promise<{ data: null; error: null }>((r) => {
      releaseUpsert = r;
    });
    let releaseRows: (r: unknown) => void = () => {};
    const slowRows = new Promise((r) => {
      releaseRows = r;
    });
    const rowsChain: Record<string, unknown> = {};
    for (const step of ['select', 'eq']) rowsChain[step] = (): unknown => rowsChain;
    rowsChain.order = (): Promise<unknown> => slowRows;
    mockFrom.mockReturnValue(ok([]));
    mockFrom
      .mockReturnValueOnce({ upsert: (): Promise<unknown> => slowUpsert })
      .mockReturnValueOnce(ok([])) // the early load: sessions
      .mockReturnValueOnce(rowsChain) // the early load: reservations, held open
      .mockReturnValueOnce(ok([{ user_id: 'u1', vote: 'approve' }])) // the tally
      .mockReturnValueOnce(
        ok([{ user_id: 'requester' }, { user_id: 'u1' }, { user_id: 'u2' }, { user_id: 'u3' }])
      );

    const voting = useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1');
    for (let i = 0; i < 4; i++) await Promise.resolve();
    // This load reads the votes before the save lands...
    const earlyLoad = useParkingStore.getState().load('house-1');
    releaseUpsert({ data: null, error: null });
    await expect(voting).resolves.toBe('pending');
    // ...and shows its result only after the save landed.
    releaseRows({ data: [serverRow([])], error: null });
    await earlyLoad;
    expect(useParkingStore.getState().reservations[0].votes).toEqual([
      { userId: 'u1', vote: 'approve' },
    ]);

    // A load that starts after the save goes by the server again.
    mockFrom.mockReturnValueOnce(ok([])).mockReturnValueOnce(ok([serverRow([])]));
    await useParkingStore.getState().load('house-1');
    expect(useParkingStore.getState().reservations[0].votes).toEqual([]);
  });

  it('takes the vote back off when it fails to save', async () => {
    useParkingStore.setState({
      reservations: [
        reservation({
          id: 'r1',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(7),
        }),
      ],
    });
    mockFrom.mockReturnValueOnce(fail('offline'));

    await expect(
      useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1')
    ).rejects.toThrow('Could not save your vote');
    expect(useParkingStore.getState().reservations[0].votes).toEqual([]);
  });

  it('keeps a vote from another housemate that arrived while the failed save was pending', async () => {
    useParkingStore.setState({
      reservations: [
        reservation({
          id: 'r1',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(7),
        }),
      ],
    });
    let release: (r: { data: null; error: { message: string } }) => void = () => {};
    const slowUpsert = new Promise<{ data: null; error: { message: string } }>((r) => {
      release = r;
    });
    mockFrom.mockReturnValueOnce({ upsert: (): Promise<unknown> => slowUpsert });

    const voting = useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1');
    await Promise.resolve();
    // A reload brings in u2's vote while ours is still saving.
    useParkingStore.setState({
      reservations: useParkingStore.getState().reservations.map((r) => ({
        ...r,
        votes: [...r.votes, { userId: 'u2', vote: 'reject' as const }],
      })),
    });

    release({ data: null, error: { message: 'offline' } });
    await expect(voting).rejects.toThrow('Could not save your vote');
    expect(useParkingStore.getState().reservations[0].votes).toEqual([
      { userId: 'u2', vote: 'reject' },
    ]);
  });

  it('does not settle a request on a vote that is still saving', async () => {
    useParkingStore.setState({
      reservations: [
        reservation({
          id: 'r1',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(7),
        }),
      ],
    });
    let release: (r: { data: null; error: null }) => void = () => {};
    const slowUpsert = new Promise<{ data: null; error: null }>((r) => {
      release = r;
    });
    mockFrom
      .mockReturnValueOnce({ upsert: (): Promise<unknown> => slowUpsert })
      .mockReturnValue(ok([{ user_id: 'requester' }, { user_id: 'u1' }]));

    const voting = useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1');
    await Promise.resolve();
    const callsBefore = mockFrom.mock.calls.length;

    await useParkingStore.getState().checkReservationAutoApply('house-1');
    expect(mockFrom.mock.calls.length).toBe(callsBefore);
    expect(useParkingStore.getState().reservations[0].status).toBe('pending');

    release({ data: null, error: null });
    await voting.catch(() => undefined);
  });

  it('refuses a second vote on a request while the first is still saving', async () => {
    useParkingStore.setState({
      reservations: [
        reservation({
          id: 'r1',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(7),
        }),
      ],
    });
    let releaseFirst: (r: { data: null; error: { message: string } }) => void = () => {};
    const firstUpsert = new Promise<{ data: null; error: { message: string } }>((r) => {
      releaseFirst = r;
    });
    mockFrom.mockReturnValueOnce({ upsert: (): Promise<unknown> => firstUpsert });

    const first = useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1');
    for (let i = 0; i < 4; i++) await Promise.resolve();

    await expect(
      useParkingStore.getState().voteOnReservation('r1', 'reject', 'house-1')
    ).rejects.toThrow('still saving');
    // The refused second tap changed nothing on screen.
    expect(useParkingStore.getState().reservations[0].votes).toEqual([
      { userId: 'u1', vote: 'approve' },
    ]);

    // The first save fails: nothing unsaved is left for auto-apply to use.
    releaseFirst({ data: null, error: { message: 'offline' } });
    await expect(first).rejects.toThrow('Could not save your vote');
    expect(useParkingStore.getState().reservations[0].votes).toEqual([]);
  });

  it('leaves no unsaved vote when a second tap lands as the first save fails', async () => {
    const { supabase } = jest.requireMock('@lib/supabase') as {
      supabase: { auth: { getSession: jest.Mock } };
    };
    const realLoad = useParkingStore.getState().load;
    try {
      useParkingStore.setState({
        // Keep the server reload out of this test: it is about the local guard.
        load: jest.fn(() => Promise.resolve()),
        reservations: [
          reservation({
            id: 'r1',
            requestedBy: 'requester',
            status: 'pending',
            date: futureDateStr(7),
          }),
        ],
      });
      let releaseFirst: (r: { data: null; error: { message: string } }) => void = () => {};
      const firstUpsert = new Promise<{ data: null; error: { message: string } }>((r) => {
        releaseFirst = r;
      });
      const session = { data: { session: { user: { id: 'u1' } } } };
      let resumeSecond: (s: typeof session) => void = () => {};
      // The second tap's sign-in check finishes the moment the first save
      // settles, before the first call has taken its vote back off the screen.
      supabase.auth.getSession
        .mockImplementationOnce(() => Promise.resolve(session))
        .mockImplementationOnce(
          () =>
            new Promise<typeof session>((r) => {
              resumeSecond = r;
            })
        );
      mockFrom
        .mockReturnValueOnce({
          upsert: (): Promise<unknown> => {
            void firstUpsert.then(() => resumeSecond(session));
            return firstUpsert;
          },
        })
        .mockReturnValueOnce(fail('offline'));

      const first = useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1');
      const second = useParkingStore.getState().voteOnReservation('r1', 'reject', 'house-1');
      for (let i = 0; i < 4; i++) await Promise.resolve();
      releaseFirst({ data: null, error: { message: 'offline' } });

      await expect(first).rejects.toThrow('Could not save your vote');
      await expect(second).rejects.toThrow();
      // Neither vote was saved, so none is left on screen for auto-apply to use.
      expect(useParkingStore.getState().reservations[0].votes).toEqual([]);
    } finally {
      useParkingStore.setState({ load: realLoad });
    }
  });

  describe('settling a request goes by the votes the server holds', () => {
    const upcoming = (votes: ParkingReservation['votes']): void => {
      useParkingStore.setState({
        current: null,
        reservations: [
          reservation({
            id: 'r1',
            requestedBy: 'requester',
            status: 'pending',
            date: futureDateStr(7),
            votes,
          }),
        ],
      });
    };
    const twoVoters = ok([{ user_id: 'requester' }, { user_id: 'u1' }, { user_id: 'u2' }]);
    const updateCalls = (): number =>
      mockFrom.mock.calls.filter((c) => c[0] === 'parking_reservations').length;

    it('settles from a vote the server holds that the screen is missing', async () => {
      // e.g. this device's save failed and was taken back, but the same vote
      // was saved from another device.
      upcoming([]);
      mockFrom
        .mockReturnValueOnce(twoVoters)
        .mockReturnValueOnce(ok([{ reservation_id: 'r1', user_id: 'u1', vote: 'approve' }]))
        .mockReturnValueOnce(ok([{ id: 'r1' }]));

      await useParkingStore.getState().checkReservationAutoApply('house-1');
      expect(useParkingStore.getState().reservations[0].status).toBe('approved');
    });

    it('does not settle from votes on screen that the server no longer holds', async () => {
      // The screen shows u1 and u2 approving (half of four: approved). On the
      // server u1 changed to reject on another device, so the request is open.
      upcoming([
        { userId: 'u1', vote: 'approve' },
        { userId: 'u2', vote: 'approve' },
      ]);
      mockFrom
        .mockReturnValueOnce(
          ok([
            { user_id: 'requester' },
            { user_id: 'u1' },
            { user_id: 'u2' },
            { user_id: 'u3' },
            { user_id: 'u4' },
          ])
        )
        .mockReturnValueOnce(
          ok([
            { reservation_id: 'r1', user_id: 'u1', vote: 'reject' },
            { reservation_id: 'r1', user_id: 'u2', vote: 'approve' },
          ])
        )
        .mockReturnValueOnce(ok([{ id: 'r1' }]));

      await useParkingStore.getState().checkReservationAutoApply('house-1');
      expect(useParkingStore.getState().reservations[0].status).toBe('pending');
      expect(updateCalls()).toBe(0);
    });

    it('settles nothing when the server left some votes out of its answer', async () => {
      upcoming([]);
      // One vote came back, but the server counts 1500 for these requests.
      const partPage = {
        data: [{ reservation_id: 'r1', user_id: 'u1', vote: 'approve' }],
        error: null,
        count: 1500,
      };
      mockFrom.mockReturnValueOnce(twoVoters).mockReturnValueOnce(dbResult(partPage));

      await useParkingStore.getState().checkReservationAutoApply('house-1');
      expect(useParkingStore.getState().reservations[0].status).toBe('pending');
      expect(updateCalls()).toBe(0);
    });

    it('settles nothing when the server votes cannot be read', async () => {
      upcoming([{ userId: 'u1', vote: 'approve' }]);
      mockFrom.mockReturnValueOnce(twoVoters).mockReturnValueOnce(fail('offline'));

      await useParkingStore.getState().checkReservationAutoApply('house-1');
      expect(useParkingStore.getState().reservations[0].status).toBe('pending');
      expect(updateCalls()).toBe(0);
    });
  });

  it('reloads from the server after a failed save, in case the same vote was saved elsewhere', async () => {
    const realLoad = useParkingStore.getState().load;
    const reload = jest.fn(() => Promise.resolve());
    try {
      useParkingStore.setState({
        load: reload,
        reservations: [
          reservation({
            id: 'r1',
            requestedBy: 'requester',
            status: 'pending',
            date: futureDateStr(7),
          }),
        ],
      });
      mockFrom.mockReturnValueOnce(fail('offline'));

      await expect(
        useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1')
      ).rejects.toThrow('Could not save your vote');
      expect(reload).toHaveBeenCalledWith('house-1');
    } finally {
      useParkingStore.setState({ load: realLoad });
    }
  });

  it('brings back the same vote saved from another device after this save fails', async () => {
    useAuthStore.setState({ houseId: 'house-1' });
    useParkingStore.setState({
      reservations: [
        reservation({
          id: 'r1',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(7),
        }),
      ],
    });
    mockFrom.mockReturnValue(ok([])); // anything else the reload asks for
    mockFrom
      // This device's save fails...
      .mockReturnValueOnce(fail('offline'))
      // ...and the reload finds the same vote, saved meanwhile from another device.
      .mockReturnValueOnce(ok([]))
      .mockReturnValueOnce(
        ok([
          {
            id: 'r1',
            requested_by: 'requester',
            date: futureDateStr(7),
            start_time: null,
            end_time: null,
            note: '',
            status: 'pending',
            created_at: '2026-12-21T08:00:00Z',
            parking_reservation_votes: [{ user_id: 'u1', vote: 'approve' }],
          },
        ])
      );

    await expect(
      useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1')
    ).rejects.toThrow('Could not save your vote');
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));

    expect(useParkingStore.getState().reservations[0].votes).toEqual([
      { userId: 'u1', vote: 'approve' },
    ]);
  });

  it('keeps a saved vote when reading the tally fails', async () => {
    useParkingStore.setState({
      reservations: [
        reservation({
          id: 'r1',
          requestedBy: 'requester',
          status: 'pending',
          date: futureDateStr(7),
        }),
      ],
    });
    mockFrom
      .mockReturnValueOnce(ok())
      .mockReturnValueOnce(fail('timeout'))
      .mockReturnValueOnce(ok([{ user_id: 'requester' }, { user_id: 'u1' }]));

    await expect(
      useParkingStore.getState().voteOnReservation('r1', 'approve', 'house-1')
    ).rejects.toThrow('Could not read vote tally');
    expect(useParkingStore.getState().reservations[0].votes).toEqual([
      { userId: 'u1', vote: 'approve' },
    ]);
  });
});

describe('tallyParkingReservationVotes', () => {
  it('counts only one current vote per member', () => {
    const tally = tallyParkingReservationVotes(
      [
        { userId: 'u1', vote: 'approve' },
        { userId: 'u1', vote: 'reject' },
      ],
      ['u1']
    );

    expect(tally.approveCount).toBe(0);
    expect(tally.rejectCount).toBe(1);
    expect(tally.status).toBe('rejected');
  });

  it('stays pending when remaining votes could still flip the result', () => {
    // 1 reject of 3 voters: below half, and the other two could still approve
    const tally = tallyParkingReservationVotes(
      [{ userId: 'u1', vote: 'reject' }],
      ['u1', 'u2', 'u3']
    );

    expect(tally.hasEveryoneVoted).toBe(false);
    expect(tally.status).toBe('pending');
  });

  it('rejects when half of the voters reject (1 of 2)', () => {
    const tally = tallyParkingReservationVotes([{ userId: 'u1', vote: 'reject' }], ['u1', 'u2']);

    expect(tally.status).toBe('rejected');
  });

  it('approves when half of 4 voters approve and fewer reject', () => {
    const tally = tallyParkingReservationVotes(
      [
        { userId: 'u1', vote: 'approve' },
        { userId: 'u2', vote: 'approve' },
        { userId: 'u3', vote: 'reject' },
      ],
      ['u1', 'u2', 'u3', 'u4']
    );

    expect(tally.status).toBe('approved');
  });

  it('stays pending with no eligible voters', () => {
    expect(tallyParkingReservationVotes([], []).status).toBe('pending');
  });

  it('uses the higher count after every eligible voter has voted', () => {
    const tally = tallyParkingReservationVotes(
      [
        { userId: 'u1', vote: 'approve' },
        { userId: 'u2', vote: 'reject' },
        { userId: 'u3', vote: 'approve' },
      ],
      ['u1', 'u2', 'u3']
    );

    expect(tally.status).toBe('approved');
  });

  it('approves early when approval lead is irreversible (3 of 5 approve)', () => {
    // 3 approve, 0 reject, 2 remaining: 3 > 0+2 → true → approved without waiting
    const tally = tallyParkingReservationVotes(
      [
        { userId: 'u1', vote: 'approve' },
        { userId: 'u2', vote: 'approve' },
        { userId: 'u3', vote: 'approve' },
      ],
      ['u1', 'u2', 'u3', 'u4', 'u5']
    );

    expect(tally.status).toBe('approved');
    expect(tally.hasEveryoneVoted).toBe(false);
  });

  it('rejects early when rejection lead is irreversible (2 of 3 reject)', () => {
    // 2 reject, 0 approve, 1 remaining: 2 > 0+1 → true → rejected without waiting
    const tally = tallyParkingReservationVotes(
      [
        { userId: 'u1', vote: 'reject' },
        { userId: 'u2', vote: 'reject' },
      ],
      ['u1', 'u2', 'u3']
    );

    expect(tally.status).toBe('rejected');
    expect(tally.hasEveryoneVoted).toBe(false);
  });

  it('approves when 1 of 2 eligible voters approves — half is enough', () => {
    const tally = tallyParkingReservationVotes([{ userId: 'u1', vote: 'approve' }], ['u1', 'u2']);

    expect(tally.status).toBe('approved');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. cancelReservation — ⚠️ BUG: no error handling
// ─────────────────────────────────────────────────────────────────────────────

describe('parkingStore — cancelReservation', () => {
  describe('the morning an overnight slot ended', () => {
    beforeEach(() => jest.useFakeTimers({ now: new Date(2026, 3, 21, 11, 0) }));
    afterEach(() => jest.useRealTimers());

    it.each([
      ['keeps a car parked again after the slot ended', new Date(2026, 3, 21, 10, 0), true],
      ['frees a car still there from the slot', new Date(2026, 3, 20, 22, 0), false],
    ])('%s', async (_label, parkedAt, stays) => {
      useParkingStore.setState({
        current: { id: 'ps1', occupant: 'Alice', startTime: parkedAt.toISOString() },
        reservations: [reservation({ status: 'approved', startTime: '22:00', endTime: '08:00' })],
      });
      mockFrom.mockReturnValueOnce(ok(null)).mockReturnValueOnce(ok([{ id: 'ps1' }]));

      await useParkingStore.getState().cancelReservation('r1', 'house-1');

      expect(useParkingStore.getState().current !== null).toBe(stays);
    });
  });

  it('removes reservation from state on success', async () => {
    useParkingStore.setState({ reservations: [reservation({ id: 'r1' })], current: null });
    mockFrom.mockReturnValue(ok());

    await useParkingStore.getState().cancelReservation('r1', 'house-1');

    expect(useParkingStore.getState().reservations).toHaveLength(0);
  });

  it('throws and keeps reservation in state when DB delete fails', async () => {
    // Error guard added: `const { error } = await ...` + `if (error) throw`.
    useParkingStore.setState({ reservations: [reservation({ id: 'r1' })], current: null });
    mockFrom.mockReturnValue(fail('network error'));

    await expect(useParkingStore.getState().cancelReservation('r1', 'house-1')).rejects.toThrow(
      'Could not cancel the reservation. Please try again.'
    );

    expect(useParkingStore.getState().reservations).toHaveLength(1); // unchanged
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// load — fetch + map, house-mismatch guard, error path
// ─────────────────────────────────────────────────────────────────────────────
describe('parkingStore — load', () => {
  it('aborts and clears loading when the houseId does not match the signed-in house', async () => {
    useAuthStore.setState({ houseId: 'house-1' });
    useParkingStore.setState({ isLoading: true });

    await useParkingStore.getState().load('someone-elses-house');

    expect(useParkingStore.getState().isLoading).toBe(false);
    expect(mockFrom).not.toHaveBeenCalled(); // never queried another house's data
  });

  it('maps the active session and reservations into state on success', async () => {
    useAuthStore.setState({ houseId: 'house-1' });
    mockFrom.mockReturnValue(ok([])); // fallback for any extra calls
    mockFrom
      .mockReturnValueOnce(
        ok([{ id: 'ps1', occupant: 'Alice', start_time: '09:00', is_active: true }])
      )
      .mockReturnValueOnce(
        ok([
          {
            id: 'r1',
            requested_by: 'Bob',
            date: futureDateStr(5),
            start_time: null,
            end_time: null,
            note: 'visitor',
            status: 'pending',
            created_at: '2026-08-01T10:00:00Z',
            parking_reservation_votes: [{ user_id: 'u2', vote: 'approve' }],
          },
        ])
      );

    await useParkingStore.getState().load('house-1');

    const s = useParkingStore.getState();
    expect(s.current).toEqual({ id: 'ps1', occupant: 'Alice', startTime: '09:00' });
    expect(s.reservations).toHaveLength(1);
    expect(s.reservations[0]).toMatchObject({
      id: 'r1',
      requestedBy: 'Bob',
      note: 'visitor',
      status: 'pending',
      votes: [{ userId: 'u2', vote: 'approve' }],
    });
    expect(s.isLoading).toBe(false);
    expect(s.error).toBeNull();
  });

  it('sets a friendly error when a query fails', async () => {
    useAuthStore.setState({ houseId: 'house-1' });
    mockFrom.mockReturnValueOnce(ok([])).mockReturnValueOnce(fail('db down'));

    await useParkingStore.getState().load('house-1');

    const s = useParkingStore.getState();
    expect(s.error).toBe('Could not load parking data. Please try again.');
    expect(s.isLoading).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// clearHistoryItem — past-only guard, not-found, success, DB error
// ─────────────────────────────────────────────────────────────────────────────
describe('parkingStore — clearHistoryItem', () => {
  it('refuses to clear a future or current reservation', async () => {
    useParkingStore.setState({ reservations: [reservation({ id: 'r1', date: futureDateStr(3) })] });

    await expect(useParkingStore.getState().clearHistoryItem('r1')).rejects.toThrow(
      'Cannot clear a future or current reservation'
    );
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('throws when the reservation is not in state', async () => {
    await expect(useParkingStore.getState().clearHistoryItem('missing')).rejects.toThrow(
      'Reservation not found'
    );
  });

  it('removes a past reservation from state on success', async () => {
    useParkingStore.setState({
      reservations: [
        reservation({ id: 'r1', date: futureDateStr(-5) }),
        reservation({ id: 'r2', date: futureDateStr(-6) }),
      ],
    });
    mockFrom.mockReturnValue(ok(null));

    await useParkingStore.getState().clearHistoryItem('r1');

    expect(useParkingStore.getState().reservations.map((r) => r.id)).toEqual(['r2']);
  });

  it('throws a friendly error and keeps state when the delete fails', async () => {
    useParkingStore.setState({
      reservations: [reservation({ id: 'r1', date: futureDateStr(-5) })],
    });
    mockFrom.mockReturnValue(fail('db error'));

    await expect(useParkingStore.getState().clearHistoryItem('r1')).rejects.toThrow(
      'Could not clear this item. Please try again.'
    );
    expect(useParkingStore.getState().reservations).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// clearAllHistory — no-op when nothing past, success, DB error
// ─────────────────────────────────────────────────────────────────────────────
describe('parkingStore — clearAllHistory', () => {
  it('is a no-op when there is no past history', async () => {
    useParkingStore.setState({ reservations: [reservation({ id: 'r1', date: futureDateStr(4) })] });

    await useParkingStore.getState().clearAllHistory('house-1');

    expect(mockFrom).not.toHaveBeenCalled();
    expect(useParkingStore.getState().reservations).toHaveLength(1);
  });

  it('deletes only past reservations, keeping current/future ones', async () => {
    useParkingStore.setState({
      reservations: [
        reservation({ id: 'past', date: futureDateStr(-5) }),
        reservation({ id: 'future', date: futureDateStr(5) }),
      ],
    });
    mockFrom.mockReturnValue(ok(null));

    await useParkingStore.getState().clearAllHistory('house-1');

    expect(useParkingStore.getState().reservations.map((r) => r.id)).toEqual(['future']);
  });

  it('throws a friendly error when the delete fails', async () => {
    useParkingStore.setState({
      reservations: [reservation({ id: 'past', date: futureDateStr(-5) })],
    });
    mockFrom.mockReturnValue(fail('db error'));

    await expect(useParkingStore.getState().clearAllHistory('house-1')).rejects.toThrow(
      'Could not clear history. Please try again.'
    );
  });
});

describe('findBlockedReservation', () => {
  // Fri 16 Oct 2026, 14:45 local
  const now = new Date(2026, 9, 16, 14, 45);
  const session = { id: 's1', occupant: 'lior', startTime: '2026-10-15T16:34:00Z' };
  const idoSlot = reservation({
    id: 'r-ido',
    requestedBy: 'ido',
    date: '2026-10-16',
    startTime: '11:00',
    endTime: '15:55',
    status: 'approved',
  });

  it("flags someone else's running slot while another car is parked", () => {
    expect(findBlockedReservation(session, [idoSlot], now)?.id).toBe('r-ido');
  });

  it('ignores the slot once the holder is the one parked', () => {
    expect(findBlockedReservation({ ...session, occupant: 'ido' }, [idoSlot], now)).toBeNull();
  });

  it('ignores a free spot', () => {
    expect(findBlockedReservation(null, [idoSlot], now)).toBeNull();
  });

  it('ignores slots that have not started or already ended', () => {
    expect(findBlockedReservation(session, [idoSlot], new Date(2026, 9, 16, 10, 59))).toBeNull();
    expect(findBlockedReservation(session, [idoSlot], new Date(2026, 9, 16, 15, 55))).toBeNull();
  });

  it('ignores pending and rejected requests', () => {
    expect(findBlockedReservation(session, [{ ...idoSlot, status: 'pending' }], now)).toBeNull();
    expect(findBlockedReservation(session, [{ ...idoSlot, status: 'rejected' }], now)).toBeNull();
  });

  it('treats an all-day reservation as running all day', () => {
    const allDay = { ...idoSlot, startTime: undefined, endTime: undefined };
    expect(findBlockedReservation(session, [allDay], new Date(2026, 9, 16, 0, 5))?.id).toBe(
      'r-ido'
    );
  });
});
