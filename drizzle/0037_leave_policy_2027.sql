-- Leave Policy 2027: what the database needs before the new rules can start.
-- Run before deploying the code that uses it. It changes no one's leave: the new rules start
-- through the leave policy job (see src/modules/leave-allocation). Safe to run more than once.

-- A leave type can be switched off. Existing types stay on.
ALTER TABLE public.leave_types
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;

-- Leave given each time something happens (bereavement, wedding) goes back to this many hours
-- after every request. Empty for all other leave.
ALTER TABLE public.leave_balances
  ADD COLUMN IF NOT EXISTS per_event_hours numeric(6, 2);

-- Each person's balances on the day the new rules started. Kept as the record of the old year,
-- and used when a request from before that day is approved, rejected or cancelled later.
CREATE TABLE IF NOT EXISTS public.leave_balance_closings (
  id serial PRIMARY KEY,
  user_id integer NOT NULL REFERENCES public.users (id),
  leave_type_id integer NOT NULL REFERENCES public.leave_types (id),
  closed_on date NOT NULL,
  balance_hours numeric(6, 2) NOT NULL,
  pending_hours numeric(6, 2) NOT NULL,
  booked_hours numeric(6, 2) NOT NULL,
  allocated_hours numeric(6, 2) NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_leave_balance_closing
  ON public.leave_balance_closings (user_id, leave_type_id);
