-- The admins' settings screen in the dashboard (Guy, 13.12), on the dialer's one-row table like the voice and model.
--   rep_*: a rep's callback - from the next business day only (Mishlav's CRM updates at the end of each business day,
--          for about two months), minutes per callback and reps at once (no two customers on the same minutes).
--   overlap_*: the caller's words over the bot - judged by meaning (ElevenLabs + a Gemini judge) or by length only,
--          and how long the caller talks before the bot stops anyway.
--   alert_phone: who gets the system's alerts on WhatsApp (credits running out, a service down). Never in code.
alter table public.dialer_control
  add column if not exists rep_next_day_only boolean not null default true,
  add column if not exists rep_slot_minutes int not null default 5 check (rep_slot_minutes between 1 and 120),
  add column if not exists rep_parallel int not null default 1 check (rep_parallel between 1 and 20),
  add column if not exists overlap_judge boolean not null default true,
  add column if not exists overlap_long_ms int not null default 1000 check (overlap_long_ms between 300 and 5000),
  add column if not exists alert_phone text;
