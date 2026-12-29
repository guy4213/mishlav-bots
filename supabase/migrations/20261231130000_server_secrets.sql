-- Secrets the server reads from the database instead of its .env (Guy, 29.12: set without a visit to the server).
-- Locked: row level security on and no policy, no grant to anon / authenticated - only the server's service key reads
-- it; no route of the dashboard reads this table. The values are put in by hand, never in git.
create table if not exists public.server_secrets (
  name text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);
alter table public.server_secrets enable row level security;
revoke all on public.server_secrets from public, anon, authenticated;
