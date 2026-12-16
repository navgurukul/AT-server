-- Some leaves need a yes from PnC and one from the manager. needs_pnc_approval says which leave
-- types, and the request keeps who gave each of the two. Wedding and election leave start with
-- it on. Safe to run more than once, but it switches those two on again.
ALTER TABLE public.leave_types
  ADD COLUMN IF NOT EXISTS needs_pnc_approval boolean NOT NULL DEFAULT false;

ALTER TABLE public.leave_requests
  ADD COLUMN IF NOT EXISTS manager_approved_by integer REFERENCES public.users (id),
  ADD COLUMN IF NOT EXISTS manager_approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS pnc_approved_by integer REFERENCES public.users (id),
  ADD COLUMN IF NOT EXISTS pnc_approved_at timestamptz;

UPDATE public.leave_types
SET needs_pnc_approval = true
WHERE regexp_replace(lower(trim(name)), '\s+leaves?$', '') IN ('wedding', 'election', 'election day')
   OR regexp_replace(lower(trim(code)), '[\s_-]+leaves?$', '') IN ('wedding', 'election', 'election_day');
