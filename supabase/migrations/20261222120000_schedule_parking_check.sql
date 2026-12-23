-- Run the parking-check Edge Function every 5 minutes.
--
-- parking-check is what takes the spot for a reservation's holder when their
-- slot starts (and frees it when the slot ends, settles overdue votes and
-- sends the parking reminders). Its header says it runs from a cron job set
-- up in the dashboard, but that job was never created, so none of this ran
-- unless someone happened to have the Parking screen open at the right time.
--
-- The job is only created on the database whose other cron jobs already call
-- this project's functions (production). Staging and local databases are
-- left alone, so they never call the production function.
do $$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron')
     or not exists (select 1 from pg_extension where extname = 'pg_net') then
    raise notice 'pg_cron or pg_net missing; parking-check not scheduled';
    return;
  end if;

  if not exists (
    select 1 from cron.job
    where command like '%https://mkzrtqhfxvggbotrzjri.supabase.co/functions/v1/%'
  ) then
    raise notice 'not the production database; parking-check not scheduled';
    return;
  end if;

  if exists (select 1 from cron.job where jobname = 'parking-check') then
    perform cron.unschedule('parking-check');
  end if;

  -- parking-check is deployed without JWT checks (it reads with its own
  -- service key), so the call needs no token.
  perform cron.schedule(
    'parking-check',
    '*/5 * * * *',
    $job$
    select net.http_post(
      url := 'https://mkzrtqhfxvggbotrzjri.supabase.co/functions/v1/parking-check',
      headers := '{"Content-Type": "application/json"}'::jsonb,
      body := '{}'::jsonb,
      timeout_milliseconds := 30000
    );
    $job$
  );
end
$$;
