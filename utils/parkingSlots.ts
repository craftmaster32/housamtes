import type { ParkingReservation } from '@stores/parkingStore';

type Slot = Pick<ParkingReservation, 'date' | 'startTime' | 'endTime' | 'endDate'>;

export const DAY_MINUTES = 24 * 60;

/** The longest booking, in days from the start day to the end day. */
export const MAX_SLOT_DAYS = 14;

export function toMinutes(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + (m ?? 0);
}

/**
 * An end time earlier than the start time means the slot runs overnight and
 * ends the next day, e.g. 22:00 – 08:00.
 */
export function isOvernight(startTime?: string, endTime?: string): boolean {
  return !!startTime && !!endTime && toMinutes(endTime) < toMinutes(startTime);
}

/** Whole calendar days from one YYYY-MM-DD to another (negative when earlier). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
}

/**
 * A slot's start and end, in minutes from midnight on its own date. A slot
 * with an end day ends on that day; without one, an end time earlier than the
 * start means the next morning. No times at all means whole days.
 */
export function slotMinutes(r: Omit<Slot, 'date'> & { date?: string }): {
  start: number;
  end: number;
} {
  const start = r.startTime ? toMinutes(r.startTime) : 0;
  const endOfDay = r.endTime ? toMinutes(r.endTime) : DAY_MINUTES;
  const spanDays = r.endDate && r.date ? daysBetween(r.date, r.endDate) : 0;
  if (spanDays > 0) {
    const end = spanDays * DAY_MINUTES + endOfDay;
    if (end > start) return { start, end };
  }
  return { start, end: isOvernight(r.startTime, r.endTime) ? endOfDay + DAY_MINUTES : endOfDay };
}

/** The slot ends on a later day than it starts (overnight or several days). */
export function endsOnLaterDay(r: Slot): boolean {
  return slotMinutes(r).end > DAY_MINUTES;
}

/**
 * The YYYY-MM-DD the slot ends on: the day of its end time (so 00:00 is the
 * new day), or the last whole day when it has no times.
 */
export function slotEndDate(r: Slot): string {
  const { end } = slotMinutes(r);
  const days = r.endTime ? Math.floor(end / DAY_MINUTES) : Math.ceil(end / DAY_MINUTES) - 1;
  const [y, m, d] = r.date.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1, d + Math.max(0, days)));
  return last.toISOString().slice(0, 10);
}

/** The moment a slot ends, in device-local time. */
export function slotEndsAt(r: Slot): Date {
  const [y, m, d] = r.date.split('-').map(Number);
  return new Date(y, m - 1, d, 0, slotMinutes(r).end);
}

/** The slot is running at `now` (start included, end not). */
export function isSlotRunning(r: Slot, now: Date): boolean {
  const [y, m, d] = r.date.split('-').map(Number);
  const startsAt = new Date(y, m - 1, d, 0, slotMinutes(r).start);
  return now >= startsAt && now < slotEndsAt(r);
}

/** The slot takes up some of this day: its own date, or a later day it runs into. */
export function slotCoversDay(r: Slot, day: string): boolean {
  const offset = daysBetween(r.date, day);
  return offset >= 0 && offset * DAY_MINUTES < slotMinutes(r).end;
}

/** The slot's last day is before `today`, so it belongs in the history. */
export function isPastSlot(r: Slot, today: string): boolean {
  return r.date < today && !slotCoversDay(r, today);
}
