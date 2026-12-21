-- Patch 35 (Dec 21, 2026): trade-path record (P-1).
-- How the price moved after each DAY call, bar by bar, stored next to the
-- grade. Record only: no grade, call or screen reads it yet.
-- Run BEFORE deploying the code that writes these columns (an unknown
-- column makes the grader's update fail).

-- Step 1
alter table public.verdict_log add column if not exists day_path jsonb;
alter table public.shadow_day_trials add column if not exists path jsonb;

-- Step 2: grants check, both directions (both tables are service-role only).
-- anon/authenticated must return ZERO rows:
--   select grantee, table_name, privilege_type from information_schema.role_table_grants
--   where table_schema = 'public' and table_name in ('verdict_log','shadow_day_trials')
--     and grantee in ('anon','authenticated');
-- service_role must still hold SELECT/INSERT/UPDATE/DELETE on both.
