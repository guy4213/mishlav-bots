-- The morning report (Guy, 26.12): every business day at 08:00, yesterday's contacts (the last business day) go by
-- WhatsApp to the people in report_phones - a summary and the Excel attached. Nothing is sent for a day without
-- activity.
--   dialer_control.report_phones: who gets it, comma-separated (the admins' settings screen). Never in code.
--   daily_reports: one row per reported day - claimed before sending, so two servers or a restart never send it twice.
--   Storage bucket "reports" (private): the day's Excel; WhatsApp gets a link that expires (it holds customers' details).
alter table public.dialer_control
  add column if not exists report_phones text;

create table if not exists public.daily_reports (
  day date primary key,
  claimed_at timestamptz not null default now(),
  contacts int,
  sent_to int,
  error text
);
alter table public.daily_reports enable row level security; -- the service role only

insert into storage.buckets (id, name, public)
values ('reports', 'reports', false)
on conflict (id) do nothing;
