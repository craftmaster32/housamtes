import {
  endsOnLaterDay,
  isOvernight,
  isPastSlot,
  isSlotRunning,
  slotCoversDay,
  slotEndDate,
  slotEndsAt,
  slotMinutes,
} from '@utils/parkingSlots';
import { addDays, slotMinutesFrom } from '../../supabase/functions/_shared/parkingSlots';

const overnight = { date: '2026-12-31', startTime: '22:00', endTime: '08:00' };
const daytime = { date: '2026-12-31', startTime: '09:00', endTime: '13:00' };
const allDay = { date: '2026-12-31' };

describe('parkingSlots', () => {
  it('treats an end earlier than the start as overnight', () => {
    expect(isOvernight('22:00', '08:00')).toBe(true);
    expect(isOvernight('09:00', '13:00')).toBe(false);
    expect(isOvernight('09:00', '09:00')).toBe(false);
    expect(isOvernight('22:00', '')).toBe(false);
  });

  it('runs an overnight slot across midnight until its end time', () => {
    expect(slotEndsAt(overnight)).toEqual(new Date(2027, 0, 1, 8, 0));
    expect(isSlotRunning(overnight, new Date(2026, 11, 31, 21, 59))).toBe(false);
    expect(isSlotRunning(overnight, new Date(2026, 11, 31, 23, 0))).toBe(true);
    expect(isSlotRunning(overnight, new Date(2027, 0, 1, 7, 59))).toBe(true);
    expect(isSlotRunning(overnight, new Date(2027, 0, 1, 8, 0))).toBe(false);
  });

  it('covers the next day only when the slot reaches into it', () => {
    expect(slotCoversDay(overnight, '2026-12-31')).toBe(true);
    expect(slotCoversDay(overnight, '2027-01-01')).toBe(true);
    expect(slotCoversDay(overnight, '2027-01-02')).toBe(false);
    expect(slotCoversDay(overnight, '2026-12-30')).toBe(false);
    expect(slotCoversDay({ ...overnight, endTime: '00:00' }, '2027-01-01')).toBe(false);
    expect(slotCoversDay(daytime, '2027-01-01')).toBe(false);
    expect(slotCoversDay(allDay, '2027-01-01')).toBe(false);
  });

  it('moves an overnight slot to history the day after it ends', () => {
    expect(isPastSlot(overnight, '2027-01-01')).toBe(false);
    expect(isPastSlot(overnight, '2027-01-02')).toBe(true);
    expect(isPastSlot(daytime, '2027-01-01')).toBe(true);
  });
});

describe('parking slots over several days', () => {
  // Fri 22:00 to Sun 10:00.
  const weekend = {
    date: '2027-01-01',
    startTime: '22:00',
    endTime: '10:00',
    endDate: '2027-01-03',
  };
  // Whole days, Mon to Wed.
  const days = { date: '2027-01-04', endDate: '2027-01-06' };

  it('ends on the picked end day', () => {
    expect(slotMinutes(weekend)).toEqual({ start: 1320, end: 2 * 1440 + 600 });
    expect(slotEndsAt(weekend)).toEqual(new Date(2027, 0, 3, 10, 0));
    expect(slotEndDate(weekend)).toBe('2027-01-03');
    expect(endsOnLaterDay(weekend)).toBe(true);
    expect(slotEndDate(days)).toBe('2027-01-06');
    expect(slotEndsAt(days)).toEqual(new Date(2027, 0, 7, 0, 0));
  });

  it('runs and covers every day up to the end', () => {
    expect(isSlotRunning(weekend, new Date(2027, 0, 2, 15, 0))).toBe(true);
    expect(isSlotRunning(weekend, new Date(2027, 0, 3, 10, 0))).toBe(false);
    expect(slotCoversDay(weekend, '2027-01-02')).toBe(true);
    expect(slotCoversDay(weekend, '2027-01-03')).toBe(true);
    expect(slotCoversDay(weekend, '2027-01-04')).toBe(false);
    expect(slotCoversDay(days, '2027-01-05')).toBe(true);
    expect(slotCoversDay(days, '2027-01-06')).toBe(true);
    expect(slotCoversDay(days, '2027-01-07')).toBe(false);
    expect(isPastSlot(weekend, '2027-01-03')).toBe(false);
    expect(isPastSlot(weekend, '2027-01-04')).toBe(true);
  });

  it('allows a later end time on the next day (longer than a day)', () => {
    const long = {
      date: '2027-01-01',
      startTime: '10:00',
      endTime: '12:00',
      endDate: '2027-01-02',
    };
    expect(slotMinutes(long)).toEqual({ start: 600, end: 1440 + 720 });
  });

  it('ends on the picked day when the end time is 00:00', () => {
    const toMidnight = {
      date: '2027-01-01',
      startTime: '22:00',
      endTime: '00:00',
      endDate: '2027-01-03',
    };
    expect(slotEndDate(toMidnight)).toBe('2027-01-03');
    expect(slotCoversDay(toMidnight, '2027-01-02')).toBe(true);
    expect(slotCoversDay(toMidnight, '2027-01-03')).toBe(false);
  });

  it('keeps the old overnight rule when no end day is set', () => {
    expect(slotEndDate({ date: '2027-01-01', startTime: '22:00', endTime: '08:00' })).toBe(
      '2027-01-02'
    );
    expect(slotEndDate({ date: '2027-01-01', startTime: '09:00', endTime: '13:00' })).toBe(
      '2027-01-01'
    );
    expect(slotEndDate({ date: '2027-01-01' })).toBe('2027-01-01');
  });
});

describe('server parking slot times', () => {
  const row = { date: '2026-12-31', start_time: '22:00', end_time: '08:00' };

  it("counts from today's midnight, across a new year", () => {
    expect(slotMinutesFrom(row, '2026-12-31')).toEqual({ start: 1320, end: 1920 });
    expect(slotMinutesFrom(row, '2027-01-01')).toEqual({ start: -120, end: 480 });
    expect(slotMinutesFrom(row, '2026-12-30')).toEqual({ start: 2760, end: 3360 });
  });

  it('keeps daytime and all-day slots on their own day', () => {
    expect(
      slotMinutesFrom({ ...row, start_time: '09:00', end_time: '13:00' }, '2026-12-31')
    ).toEqual({ start: 540, end: 780 });
    expect(slotMinutesFrom({ ...row, start_time: null, end_time: null }, '2026-12-31')).toEqual({
      start: 0,
      end: 1440,
    });
  });

  it('runs a booking over several days to its end day', () => {
    const weekend = { ...row, date: '2027-01-01', end_time: '10:00', end_date: '2027-01-03' };
    expect(slotMinutesFrom(weekend, '2027-01-02')).toEqual({ start: -120, end: 1440 + 600 });
    expect(slotMinutesFrom(weekend, '2027-01-03')).toEqual({ start: -1560, end: 600 });
    expect(
      slotMinutesFrom(
        { date: '2027-01-04', start_time: null, end_time: null, end_date: '2027-01-06' },
        '2027-01-05'
      )
    ).toEqual({ start: -1440, end: 2880 });
  });

  it('matches the app for every kind of slot', () => {
    const slots = [
      { date: '2027-01-01', startTime: '22:00', endTime: '08:00' },
      { date: '2027-01-01', startTime: '09:00', endTime: '13:00' },
      { date: '2027-01-01' },
      { date: '2027-01-01', startTime: '22:00', endTime: '10:00', endDate: '2027-01-03' },
      { date: '2027-01-01', startTime: '10:00', endTime: '12:00', endDate: '2027-01-02' },
      { date: '2027-01-01', endDate: '2027-01-05' },
    ];
    for (const s of slots) {
      expect(
        slotMinutesFrom(
          {
            date: s.date,
            start_time: s.startTime ?? null,
            end_time: s.endTime ?? null,
            end_date: s.endDate ?? null,
          },
          s.date
        )
      ).toEqual(slotMinutes(s));
    }
  });

  it('steps by calendar day, also across a clock change', () => {
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31');
    expect(addDays('2026-03-07', 1)).toBe('2026-03-08');
  });
});
