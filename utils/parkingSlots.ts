import type { ParkingReservation } from '@stores/parkingStore';

type Slot = Pick<ParkingReservation, 'date' | 'startTime' | 'endTime'>;

export const DAY_MINUTES = 24 * 60;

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

/**
 * A slot's start and end, in minutes from midnight on its own date. An
 * overnight slot ends past 1440; no times at all means the whole day.
 */
export function slotMinutes(r: Omit<Slot, 'date'>): { start: number; end: number } {
  const start = r.startTime ? toMinutes(r.startTime) : 0;
  const end = r.endTime ? toMinutes(r.endTime) : DAY_MINUTES;
  return { start, end: isOvernight(r.startTime, r.endTime) ? end + DAY_MINUTES : end };
}

/** Whole calendar days from one YYYY-MM-DD to another (negative when earlier). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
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

/** The slot takes up some of this day: its own date, or the morning after. */
export function slotCoversDay(r: Slot, day: string): boolean {
  const offset = daysBetween(r.date, day);
  return offset === 0 || (offset === 1 && slotMinutes(r).end > DAY_MINUTES);
}

/** The slot's last day is before `today`, so it belongs in the history. */
export function isPastSlot(r: Slot, today: string): boolean {
  return r.date < today && !slotCoversDay(r, today);
}
