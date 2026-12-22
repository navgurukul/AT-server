-- ST-310 / ST-313 / ST-314: map leave allocations to a calendar year and set up the 2027 leave year.
-- Hand-run (like 0022+). Idempotent: safe to run more than once.

BEGIN;

-- 1. Year on balances: existing rows are 2026 allocations; COMP_OFF is not mapped to a year (NULL).
ALTER TABLE public.leave_balances ADD COLUMN IF NOT EXISTS "year" integer;
UPDATE public.leave_balances b
   SET "year" = 2026
  FROM public.leave_types t
 WHERE t.id = b.leave_type_id AND t.code <> 'COMP_OFF' AND b."year" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_leave_balance_user_type_year
  ON public.leave_balances (user_id, leave_type_id, COALESCE("year", 0));

-- 2. Year (and an optional per-year label) on policies: existing rows are the 2026 rules.
ALTER TABLE public.leave_policies ADD COLUMN IF NOT EXISTS "year" integer;
UPDATE public.leave_policies SET "year" = 2026 WHERE "year" IS NULL;
ALTER TABLE public.leave_policies ALTER COLUMN "year" SET NOT NULL;
ALTER TABLE public.leave_policies ADD COLUMN IF NOT EXISTS display_name text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_leave_policy_org_type_year
  ON public.leave_policies (org_id, leave_type_id, "year");

-- 3. Cross-year split on requests.
ALTER TABLE public.leave_requests ADD COLUMN IF NOT EXISTS prior_year_hours numeric(6,2) NOT NULL DEFAULT 0;

-- 4. Year-end runs / year-open marker.
CREATE TABLE IF NOT EXISTS public.leave_year_runs (
  "year" integer PRIMARY KEY,
  run_at timestamptz NOT NULL,
  alert_email text,
  status varchar(20) NOT NULL DEFAULT 'scheduled',
  started_at timestamptz,
  finished_at timestamptz,
  opened_at timestamptz,
  report jsonb,
  error text
);
INSERT INTO public.leave_year_runs ("year", run_at, status, finished_at, opened_at)
VALUES (2026, '2026-01-01 07:00:00+05:30', 'completed', now(), now())
ON CONFLICT ("year") DO NOTHING;
INSERT INTO public.leave_year_runs ("year", run_at, alert_email, status)
VALUES (2027, '2027-01-01 07:00:00+05:30', 'amruta@navgurukul.org', 'scheduled')
ON CONFLICT ("year") DO NOTHING;

-- 5. Allocation-log uniqueness the code already relies on (missing on some databases).
CREATE UNIQUE INDEX IF NOT EXISTS uq_leave_allocation_log
  ON public.leave_allocation_logs (user_id, allocation_type);

-- 6. New leave types (per org that has Casual Leave).
INSERT INTO public.leave_types (org_id, code, name, paid, requires_approval, description, max_per_request_hours)
SELECT o.org_id, v.code, v.name, true, true, v.description, v.max_hours
  FROM (SELECT DISTINCT org_id FROM public.leave_types WHERE code = 'CL') o
 CROSS JOIN (VALUES
   ('PRL', 'Privilege Leave',  'Privilege Leave (from 2027)', 240.00::numeric),
   ('TUB', 'Tubectomy Leave',  'Handled by PnC',              0.00::numeric),
   ('SUR', 'Surrogate Leave',  'Handled by PnC',              0.00::numeric)
 ) AS v(code, name, description, max_hours)
 WHERE NOT EXISTS (
   SELECT 1 FROM public.leave_types t WHERE t.org_id = o.org_id AND t.code = v.code
 );

-- 7. PnC-handled new types get a 0 policy in 2026 too (admin may apply them for 2026 dates).
INSERT INTO public.leave_policies (org_id, leave_type_id, valid_employment_types, requires_alumni, trigger_event,
                                   base_allocation_days, is_prorated, accrual_rule, carry_forward_rule, max_balance, "year")
SELECT t.org_id, t.id, '{}', NULL, 'DAY_1', 0, false, '{"type":"on_demand"}', '{"type":"none"}', 0, 2026
  FROM public.leave_types t
 WHERE t.code IN ('TUB', 'SUR')
ON CONFLICT (org_id, leave_type_id, "year") DO NOTHING;

-- 8. 2026 CL carry rule: up to 5 days into the next year's Wellness/Casual (WL).
UPDATE public.leave_policies p
   SET carry_forward_rule = '{"type":"carry","cap_days":5,"target_code":"WL"}'
  FROM public.leave_types t
 WHERE t.id = p.leave_type_id AND t.code = 'CL' AND p."year" = 2026;

-- 9. 2027 rules: copy every 2026 rule except CL (CL does not exist in 2027) and PRL (added below).
--    Allocations in 2027 are for Full Time Employees only: consultants, part-time/hourly,
--    interns (pending intern rules) and unknown types get rows with 0.
INSERT INTO public.leave_policies (org_id, leave_type_id, valid_employment_types, requires_alumni, trigger_event,
                                   base_allocation_days, is_prorated, accrual_rule, carry_forward_rule, max_balance, "year")
SELECT p.org_id, p.leave_type_id,
       CASE WHEN p.base_allocation_days > 0 THEN '{FTE}'::varchar(50)[] ELSE p.valid_employment_types END,
       p.requires_alumni, p.trigger_event, p.base_allocation_days, p.is_prorated, p.accrual_rule,
       '{"type":"none"}', p.max_balance, 2027
  FROM public.leave_policies p
  JOIN public.leave_types t ON t.id = p.leave_type_id
 WHERE p."year" = 2026 AND t.code NOT IN ('CL', 'PRL')
ON CONFLICT (org_id, leave_type_id, "year") DO NOTHING;

-- Wellness becomes Wellness/Casual with 12 days in 2027.
UPDATE public.leave_policies p
   SET base_allocation_days = 12, max_balance = NULL, display_name = 'Wellness/Casual Leave'
  FROM public.leave_types t
 WHERE t.id = p.leave_type_id AND t.code = 'WL' AND p."year" = 2027;

-- Privilege Leave: 13 days, prorated for joiners; from 2027 carry up to 30, excess listed for payout.
INSERT INTO public.leave_policies (org_id, leave_type_id, valid_employment_types, requires_alumni, trigger_event,
                                   base_allocation_days, is_prorated, accrual_rule, carry_forward_rule, max_balance, "year")
SELECT t.org_id, t.id, '{FTE}', NULL, 'DAY_1', 13, true, '{"type":"annual"}',
       '{"type":"carry","cap_days":30,"target_code":"PRL","payout_excess":true}', NULL, 2027
  FROM public.leave_types t
 WHERE t.code = 'PRL'
ON CONFLICT (org_id, leave_type_id, "year") DO NOTHING;

COMMIT;
