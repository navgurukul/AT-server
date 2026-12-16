-- One waiting comp-off request per person and day, also when two entries are saved at once.
CREATE UNIQUE INDEX IF NOT EXISTS uq_comp_off_request_per_day
  ON public.comp_off_credits (user_id, work_date)
  WHERE status = 'requested';
