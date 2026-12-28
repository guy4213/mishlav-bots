-- The end-of-day review by Gemini on the server, in shadow (Guy, 27.12): before it may replace the daily Claude
-- review, it runs beside it for a few days and only records what it would decide - no status changes here. The
-- Claude review compares it with the final statuses and reports the agreement in its summary.
create table if not exists public.shadow_reviews (
  call_id     text primary key references public.calls (call_id) on delete cascade,
  day         date not null,                 -- the business day (Asia/Jerusalem)
  decision    text not null,                 -- retry / rep / not_interested / callback / registered / link_sent / ...
  note        text,
  status_then text,                          -- the contact's status when it was reviewed
  model       text,                          -- null: no model asked (the customer said nothing)
  created_at  timestamptz not null default now()
);
create index if not exists shadow_reviews_day on public.shadow_reviews (day);
alter table public.shadow_reviews enable row level security;
