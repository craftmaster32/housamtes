import type { ParkingReservation } from '@stores/parkingStore';
import { isOvernight } from '@utils/parkingSlots';

/** "08:40" from an ISO timestamp, in the user's locale. */
export function formatTime(iso: string, locale: string): string {
  return new Date(iso).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

export interface SinceParts {
  /** null when parked today; "yesterday" or e.g. "Fri, Oct 30" otherwise. */
  day: string | null;
  time: string;
}

/**
 * When a car was parked, split into a day and a time, so an old claim doesn't
 * look like it's from today. The day is null when it was parked today.
 */
export function formatSince(
  iso: string,
  locale: string,
  yesterdayLabel: string,
  now: Date = new Date()
): SinceParts {
  const parked = new Date(iso);
  const time = formatTime(iso, locale);
  const parkedDay = toDateString(parked);
  if (parkedDay === toDateString(now)) return { day: null, time };
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (parkedDay === toDateString(yesterday)) return { day: yesterdayLabel, time };
  const day = parked.toLocaleDateString(locale, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  return { day, time };
}

/** Local YYYY-MM-DD for a Date. */
export function toDateString(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Today's local YYYY-MM-DD. */
export function todayString(): string {
  return toDateString(new Date());
}

/** The YYYY-MM-DD this many days after (or before) another. */
export function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return toDateString(new Date(y, m - 1, d + days));
}

export interface DateParts {
  dayNum: string;
  monthAbbr: string;
  /** Month as written in a sentence, e.g. "Oct". */
  monthShort: string;
  weekdayFull: string;
  weekdayShort: string;
}

/** Day number, month and weekday names for a YYYY-MM-DD string. */
export function parseDateParts(dateStr: string, locale: string): DateParts {
  const [y, m, d] = dateStr.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return {
    dayNum: String(d),
    monthAbbr: date.toLocaleString(locale, { month: 'short' }).toUpperCase(),
    monthShort: date.toLocaleString(locale, { month: 'short' }),
    weekdayFull: date.toLocaleString(locale, { weekday: 'long' }),
    weekdayShort: date.toLocaleString(locale, { weekday: 'short' }).toUpperCase(),
  };
}

/** Timed reservations first (earliest start), all-day ones last. */
export function byStartTime(a: ParkingReservation, b: ParkingReservation): number {
  if (!a.startTime && !b.startTime) return 0;
  if (!a.startTime) return 1;
  if (!b.startTime) return -1;
  return a.startTime.localeCompare(b.startTime);
}

/** By date, then `byStartTime` — last night's overnight slot comes first. */
export function byDayThenStart(a: ParkingReservation, b: ParkingReservation): number {
  return a.date.localeCompare(b.date) || byStartTime(a, b);
}

/** A short day name for a YYYY-MM-DD, e.g. "Fri, 2 Jan". */
export function shortDayLabel(dateStr: string, locale: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(locale, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
}

/** The reservation has an end day after its start day (a booking over days). */
export function hasEndDay(r: Partial<Pick<ParkingReservation, 'date' | 'endDate'>>): boolean {
  return !!r.endDate && !!r.date && r.endDate > r.date;
}

/**
 * "09:00 – 13:00", "09:00", or null when the reservation is all day. An
 * overnight one ends with the given label: "22:00 – 08:00 (next day)". One
 * with an end day names it: "22:00 – Fri, 2 Jan, 08:00".
 */
export function timeRange(
  r: Pick<ParkingReservation, 'startTime' | 'endTime'> &
    Partial<Pick<ParkingReservation, 'date' | 'endDate'>>,
  nextDayLabel: string,
  endDayLabel?: string
): string | null {
  if (!r.startTime) return null;
  if (endDayLabel && hasEndDay(r)) {
    return `${r.startTime} – ${endDayLabel}${r.endTime ? `, ${r.endTime}` : ''}`;
  }
  const nextDay = isOvernight(r.startTime, r.endTime) ? ` (${nextDayLabel})` : '';
  return `${r.startTime}${r.endTime ? ` – ${r.endTime}` : ''}${nextDay}`;
}
