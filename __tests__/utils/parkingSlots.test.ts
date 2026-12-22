import {
  isOvernight,
  isPastSlot,
  isSlotRunning,
  slotCoversDay,
  slotEndsAt,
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

  it('steps by calendar day, also across a clock change', () => {
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31');
    expect(addDays('2026-03-07', 1)).toBe('2026-03-08');
  });
});
