-- Comp-off that starts with the employee's timesheet: 'requested' waits for the manager, and
-- 'rejected' is the manager's no. New values can only be used after this file is committed, so
-- the index that uses one is in 0041. Safe to run more than once.
ALTER TYPE public.comp_off_status ADD VALUE IF NOT EXISTS 'requested';
ALTER TYPE public.comp_off_status ADD VALUE IF NOT EXISTS 'rejected';
