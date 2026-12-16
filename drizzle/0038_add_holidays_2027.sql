-- NG Holiday Calendar 2027, from section 5 of the Leave Policy 2027.
-- Dates that already have a row are left as they are. Safe to run more than once.
-- Election Day depends on the state, so it isn't listed here.

INSERT INTO public.org_holidays (org_id, date, name, is_working_day)
SELECT o.id, h.date::date, h.name, false
FROM public.orgs o
CROSS JOIN (
  VALUES
    ('2027-01-14', 'Makar Sankranti'),
    ('2027-01-26', 'Republic Day'),
    ('2027-03-10', 'Eid-ul-Fitr'),                      -- tentative
    ('2027-03-23', 'Holi'),
    ('2027-04-15', 'Ram Navami / Himachal Day'),
    ('2027-05-01', 'Labour Day / Maharashtra Day'),
    ('2027-05-17', 'Bakrid / Eid-ul-Adha'),             -- tentative
    ('2027-08-15', 'Independence Day'),
    ('2027-08-16', 'Independence Day (substitute)'),
    ('2027-09-04', 'Ganesh Chaturthi'),
    ('2027-10-02', 'Gandhi Jayanti'),
    ('2027-10-29', 'Diwali'),
    ('2027-10-30', 'Diwali (Govardhan Puja)'),          -- tentative
    ('2027-11-14', 'Guru Nanak Jayanti'),
    ('2027-12-25', 'Christmas'),
    ('2027-12-31', 'New Year''s Eve')
) AS h(date, name)
ON CONFLICT (org_id, date) DO NOTHING;
