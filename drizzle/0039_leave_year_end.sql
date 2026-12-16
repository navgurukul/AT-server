-- Year-end for leave: balances are closed every 1 January, not only when Leave Policy 2027 starts.
-- Run before deploying the code that uses it. It changes no one's leave. Safe to run more than once.

-- What happened to the unused hours of a closed balance. carry_limit_hours is the most that may
-- move to the next year; empty means the leave lapses.
ALTER TABLE public.leave_balance_closings
  ADD COLUMN IF NOT EXISTS carry_limit_hours numeric(6, 2),
  ADD COLUMN IF NOT EXISTS carried_hours numeric(6, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS paid_out_hours numeric(6, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS carried_to_leave_type_id integer REFERENCES public.leave_types (id);

-- One closing per person, leave and year, instead of one for ever.
CREATE UNIQUE INDEX IF NOT EXISTS uq_leave_balance_closing_day
  ON public.leave_balance_closings (user_id, leave_type_id, closed_on);
DROP INDEX IF EXISTS public.uq_leave_balance_closing;
