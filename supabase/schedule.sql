-- OneHook on Vercel + Supabase: the once-a-minute tick.
--
-- Vercel functions only run when something calls them, so nothing would send retries
-- on its own. This asks your Supabase database to call OneHook every minute.
-- Each tick sends any retries that are due and clears out old call history.
--
-- Run this once in the Supabase SQL editor, after your first deploy.
-- Replace the two placeholder values first:
--   1. your production address, with no trailing slash
--   2. the same value you set as CRON_SECRET in Vercel

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Kept encrypted in Supabase Vault rather than written into the job itself.
select vault.create_secret('https://YOUR-APP.vercel.app', 'onehook_url');
select vault.create_secret('YOUR_CRON_SECRET', 'onehook_cron_secret');

select cron.schedule(
  'onehook-tick',
  '* * * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'onehook_url') || '/api/cron/tick',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'onehook_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 5000
  );
  $$
);

-- To check it is running:   select * from cron.job_run_details order by start_time desc limit 5;
-- To stop it:               select cron.unschedule('onehook-tick');
-- To change the address or secret later, update the two Vault entries in the
-- Supabase dashboard; the job reads them on every run.
