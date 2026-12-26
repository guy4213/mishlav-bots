-- The bot's fixed sentences, edited in the dashboard (Guy, 26.12): every activation is a version - who, when, what
-- changed - and the latest one is the one the bot says. Version 1 is the sentences as they were at launch (no
-- changes): going back to any version adds a new one with its sentences, so the history is never rewritten.
--   sentences: only the changed sentences, by id (apps/backend/src/sentences.ts):
--     { "open": { "male": "...", "female": "...", "unknown": "..." }, "link_sent": { "all": "..." } }
create table if not exists public.bot_sentence_versions (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  created_by text not null,
  note text not null,
  sentences jsonb not null default '{}'::jsonb
);
alter table public.bot_sentence_versions enable row level security; -- the service role only

insert into public.bot_sentence_versions (created_by, note, sentences)
select 'המערכת', 'המקור – המשפטים של ההשקה', '{}'::jsonb
where not exists (select 1 from public.bot_sentence_versions);
