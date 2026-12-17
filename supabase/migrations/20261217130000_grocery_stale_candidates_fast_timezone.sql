-- Speed up grocery_stale_candidates (runs every 5 minutes via grocery-reminder-check).
--
-- The old version validated each house's timezone by materialising the whole
-- pg_timezone_names view, which reads every timezone file from disk. On our small
-- database that took ~1 second per run (measured 957 ms with EXPLAIN ANALYZE),
-- every 5 minutes, all on the same server that answers the app. The same query
-- with a direct timezone check runs in ~2 ms.
--
-- safe_timezone() returns the given name when Postgres accepts it, else 'UTC' —
-- the same fallback as before, without scanning the full timezone list.

CREATE OR REPLACE FUNCTION public.safe_timezone(p_tz text)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog
AS $$
BEGIN
  IF p_tz IS NULL OR btrim(p_tz) = '' THEN
    RETURN 'UTC';
  END IF;
  PERFORM now() AT TIME ZONE p_tz;
  RETURN p_tz;
EXCEPTION WHEN OTHERS THEN
  RETURN 'UTC';
END;
$$;

REVOKE ALL ON FUNCTION public.safe_timezone(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.safe_timezone(text) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.safe_timezone(text) TO service_role;

CREATE OR REPLACE FUNCTION grocery_stale_candidates(
  p_now            timestamptz,
  p_cutoff         timestamptz,
  p_cooldown_since timestamptz,
  p_from_hour      integer,
  p_until_hour     integer,
  p_per_house      integer
)
RETURNS TABLE (id uuid, house_id uuid, name text, added_by text, is_personal boolean)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
  WITH house_hours AS (
    SELECT h.id,
           extract(hour FROM p_now AT TIME ZONE public.safe_timezone(h.timezone))::integer AS local_hour
    FROM houses h
  ),
  daytime AS (
    SELECT hh.id
    FROM house_hours hh
    WHERE hh.local_hour >= p_from_hour
      AND hh.local_hour < p_until_hour
      AND NOT EXISTS (
        SELECT 1 FROM grocery_items r
        WHERE r.house_id = hh.id AND r.stale_notified_at >= p_cooldown_since
      )
  ),
  ranked AS (
    SELECT gi.id, gi.house_id, gi.name, gi.added_by, gi.is_personal,
           row_number() OVER (PARTITION BY gi.house_id ORDER BY gi.created_at, gi.id) AS rn
    FROM grocery_items gi
    JOIN daytime d ON d.id = gi.house_id
    WHERE gi.stale_notified_at IS NULL
      AND gi.is_checked = false
      AND gi.is_draft = false
      AND gi.created_at <= p_cutoff
  )
  SELECT ranked.id, ranked.house_id, ranked.name, ranked.added_by, ranked.is_personal
  FROM ranked
  WHERE ranked.rn <= p_per_house
  ORDER BY ranked.house_id, ranked.rn;
$$;

REVOKE ALL ON FUNCTION grocery_stale_candidates(timestamptz, timestamptz, timestamptz, integer, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION grocery_stale_candidates(timestamptz, timestamptz, timestamptz, integer, integer, integer) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION grocery_stale_candidates(timestamptz, timestamptz, timestamptz, integer, integer, integer) TO service_role;
