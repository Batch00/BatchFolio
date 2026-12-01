-- Written 2026-12-01. Run by hand in the Supabase SQL editor. Recorded here for history.
--
-- Why: the 23:00 UTC nightly-snapshot run timed out waiting on SimpleFIN (over 100s) on
-- 2026-11-23, 2026-11-30 and 2026-12-01, while the 23:30 UTC retry synced fine. Both jobs
-- move off the top of the hour, to 22:20 and 22:50 UTC (4:20 and 4:50 PM Central, 5:20 and
-- 5:50 PM during daylight saving). Both stay before midnight UTC, so the snapshot date is
-- unchanged.

select cron.alter_job(
  job_id := (select jobid from cron.job where jobname = 'nightly-snapshot-retry'),
  schedule := '50 22 * * *'
);

select cron.alter_job(
  job_id := (select jobid from cron.job
             where command ilike '%nightly-snapshot%'
               and jobname is distinct from 'nightly-snapshot-retry'),
  schedule := '20 22 * * *'
);

select jobname, schedule from cron.job where command ilike '%nightly-snapshot%';
