-- Of the day's dialer calls, how many may be repeat calls (Guy, 30.12: set from the dashboard's settings).
-- null: settings.yaml's dialing.daily_retry_limit.
alter table public.dialer_control add column if not exists retry_limit integer check (retry_limit is null or retry_limit >= 0);
