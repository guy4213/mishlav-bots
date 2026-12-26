-- The business hours from the dashboard (Guy, 27.12): admins change the days and the hours the bot calls in.
-- null = settings.yaml's business_hours (as before). Holidays, half days and the time zone stay in settings.yaml.
alter table public.dialer_control
  add column if not exists biz_open text,
  add column if not exists biz_close text,
  add column if not exists biz_days text;
comment on column public.dialer_control.biz_days is 'comma-separated: sun,mon,tue,wed,thu (null: settings.yaml)';
