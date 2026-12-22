// Parking slot times, shared by parking-check and parking-toggle.
// Mirrors utils/parkingSlots.ts in the app.

const DAY_MINUTES = 24 * 60;

export interface SlotRow {
  date: string;
  start_time: string | null;
  end_time: string | null;
}

export function toMinutes(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

// A slot's start and end in minutes from midnight on `today`: yesterday's slots
// start below 0, tomorrow's from 1440. An end time earlier than the start time
// means the slot runs overnight and ends the next day.
export function slotMinutesFrom(r: SlotRow, today: string): { start: number; end: number } {
  const offset = Math.round((Date.parse(r.date) - Date.parse(today)) / 86_400_000) * DAY_MINUTES;
  const start = r.start_time ? toMinutes(r.start_time) : 0;
  let end = r.end_time ? toMinutes(r.end_time) : DAY_MINUTES;
  if (r.start_time && r.end_time && end < start) end += DAY_MINUTES;
  return { start: offset + start, end: offset + end };
}

// The YYYY-MM-DD this many calendar days later (or earlier). Works on the date
// alone, so a clock change can't make it skip a day.
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
}
