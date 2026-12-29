-- Parking bookings over several days: an optional last day.
--
-- A reservation starts on `date` (at start_time, or midnight) and, without an
-- end_date, ends that day — or the next morning when end_time is earlier than
-- start_time (overnight). With an end_date it ends on that day, at end_time
-- (or the end of the day when there are no times).

ALTER TABLE public.parking_reservations
  ADD COLUMN IF NOT EXISTS end_date date;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'parking_reservations_end_date_check'
      AND conrelid = 'public.parking_reservations'::regclass
  ) THEN
    ALTER TABLE public.parking_reservations
      ADD CONSTRAINT parking_reservations_end_date_check
      CHECK (end_date IS NULL OR (end_date > date AND end_date <= date + 14));
  END IF;
END $$;

-- parking-check looks up bookings that started earlier but still run.
CREATE INDEX IF NOT EXISTS parking_reservations_end_date_idx
  ON public.parking_reservations (end_date)
  WHERE end_date IS NOT NULL;
