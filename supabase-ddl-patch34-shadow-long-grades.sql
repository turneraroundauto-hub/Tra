-- patch34 (Dec 12, 2026): grade every shadow DAY trial on the LONG rule too,
-- so each trial's call reads DAY and LONG side by side on one row (Mr. T:
-- "write for day and long on the same trial so it can be seen linearly").
-- LONG = the same 5+14 session rule as verdict_log (ah.gradeLongCall), from
-- the run's entry price. Apply BEFORE deploying the code that writes these
-- columns. No new table: existing grants on shadow_day_trials carry over.

alter table public.shadow_day_trials
  add column if not exists long5_target_date  date,
  add column if not exists long14_target_date date,
  add column if not exists long14_due_at      timestamptz,
  add column if not exists long_return5_pct   numeric,
  add column if not exists long_return14_pct  numeric,
  add column if not exists long_grades        jsonb,
  add column if not exists long_graded_at     timestamptz;

create index if not exists shadow_day_trials_long_due
  on public.shadow_day_trials (long14_due_at) where long_graded_at is null;

-- Verify (both directions):
-- select grantee, privilege_type from information_schema.role_table_grants
--  where table_schema='public' and table_name='shadow_day_trials'
--    and grantee in ('anon','authenticated','service_role');
