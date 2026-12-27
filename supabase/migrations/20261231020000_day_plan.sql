-- The contacts screen's "היום" and "מחר" (Guy, 27.12): who the dialer calls on a day, in three groups - calls set
-- for that day (callbacks), the repeat calls due by then (at most the day's retry cap) and the new contacts that fill
-- the rest of the daily limit. The same order as bot_next_due_for. A retry due on a day and left out by the cap is
-- in the next day's list.

-- one day's picks: the contacts not in p_skip, for p_room calls of which at most p_retry_room are retries
create or replace function public.bot_plan_pick(p_end timestamptz, p_courses text[], p_room integer, p_retry_room integer,
                                                p_skip text[] default '{}')
returns table (gold_record_id text, grp text, n bigint)
language sql
stable
set search_path = ''
as $$
  with d as (
    select s.gold_record_id as id, s.bot_status as st, s.next_call_at as at
      from public.bot_state s
      join public.contacts c on c.gold_record_id = s.gold_record_id
     where s.bot_status in ('new', 'queued', 'callback')
       and s.gold_record_id not like 'TEST-%'
       and (coalesce(cardinality(p_courses), 0) = 0 or trim(c.requested_course) = any (p_courses))
       and not (s.gold_record_id = any (coalesce(p_skip, '{}')))
       and (s.next_call_at is null or s.next_call_at < p_end)
  ),
  cb as (select id, row_number() over (order by at nulls first, id) as n from d where st = 'callback'),
  cbl as (select id, n from cb where n <= p_room),
  rt as (select id, row_number() over (order by at nulls first, id) as n from d where st = 'queued'),
  rtl as (select id, n from rt where n <= least(p_retry_room, p_room - (select count(*) from cbl))),
  nw as (select id, row_number() over (order by at nulls last, id) as n from d where st = 'new'),
  nwl as (select id, n from nw where n <= p_room - (select count(*) from cbl) - (select count(*) from rtl))
  select id, 'callback', n from cbl
  union all select id, 'retry', n from rtl
  union all select id, 'new', n from nwl
$$;

revoke execute on function public.bot_plan_pick(timestamptz, text[], integer, integer, text[]) from public, anon, authenticated;
grant execute on function public.bot_plan_pick(timestamptz, text[], integer, integer, text[]) to service_role;

-- a day's picks with what the screen shows: the attempt (the streak + 1), the time set, and the last call
create or replace function public.bot_plan_items(p_ids text[], p_grps text[], p_ns bigint[])
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', p.id, 'group', p.grp, 'attempt', s.no_answer_streak + 1, 'at', s.next_call_at, 'callback_at', s.callback_at,
           'last_at', l.started_at, 'last_outcome', l.outcome, 'last_answered', coalesce(l.answered, false),
           'last_spoke', coalesce(l.spoke, false))
         order by case p.grp when 'callback' then 0 when 'retry' then 1 else 2 end, p.n), '[]'::jsonb)
    from unnest(p_ids, p_grps, p_ns) as p(id, grp, n)
    join public.bot_state s on s.gold_record_id = p.id
    left join lateral (
      select k.started_at, k.outcome, k.answered,
             (jsonb_typeof(k.transcript) = 'array'
              and exists (select 1 from jsonb_array_elements(k.transcript) e where e->>'role' = 'user')) as spoke
        from public.calls k where k.gold_record_id = p.id order by k.started_at desc limit 1
    ) l on true
$$;

revoke execute on function public.bot_plan_items(text[], text[], bigint[]) from public, anon, authenticated;
grant execute on function public.bot_plan_items(text[], text[], bigint[]) to service_role;

-- today (from p_today_start; p_today_open false: the dialer is done for today - after closing or not a business
-- day) and the next business day (up to p_next_end)
create or replace function public.bot_day_plan(p_today_start timestamptz, p_today_open boolean, p_next_end timestamptz,
                                               p_courses text[] default null, p_daily_limit integer default null,
                                               p_retry_limit integer default null)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  -- the server's limit, else the switch's (the dialer not loaded yet); none at all: no limit
  v_lim int := coalesce(p_daily_limit, (select daily_limit from public.dialer_control limit 1), 100000);
  v_rlim int := coalesce(p_retry_limit, 100000);
  v_done int;
  v_rdone int;
  v_ids text[];
  v_grps text[];
  v_ns bigint[];
  v_today jsonb;
begin
  select count(*),
         count(*) filter (where exists (select 1 from public.calls e
                                         where e.gold_record_id = k.gold_record_id and e.started_at < k.started_at))
    into v_done, v_rdone
    from public.calls k
   where k.origin = 'dialer' and k.started_at >= p_today_start;

  select coalesce(array_agg(gold_record_id), '{}'), coalesce(array_agg(grp), '{}'), coalesce(array_agg(n), '{}')
    into v_ids, v_grps, v_ns
    from public.bot_plan_pick(p_today_start + interval '1 day', p_courses,
                              case when p_today_open then greatest(v_lim - v_done, 0) else 0 end,
                              greatest(v_rlim - v_rdone, 0));
  v_today := jsonb_build_object('done', v_done, 'retries_done', v_rdone, 'limit', nullif(v_lim, 100000),
                                'items', public.bot_plan_items(v_ids, v_grps, v_ns));

  return jsonb_build_object(
    'today', v_today,
    'next', (select jsonb_build_object('done', 0, 'retries_done', 0, 'limit', nullif(v_lim, 100000),
                                       'items', public.bot_plan_items(coalesce(array_agg(q.gold_record_id), '{}'),
                                                                      coalesce(array_agg(q.grp), '{}'),
                                                                      coalesce(array_agg(q.n), '{}')))
               from public.bot_plan_pick(p_next_end, p_courses, v_lim, v_rlim, v_ids) q));
end $$;

revoke execute on function public.bot_day_plan(timestamptz, boolean, timestamptz, text[], integer, integer) from public, anon, authenticated;
grant execute on function public.bot_day_plan(timestamptz, boolean, timestamptz, text[], integer, integer) to service_role;

-- Each dialer call's attempt for its contact (1 = the first call, 2 = the first repeat ...): the calls screen shows
-- "ניסיון 2/4" and filters first calls / repeat calls (Guy, 27.12). Set when the call row is made.
alter table public.calls add column if not exists attempt integer;

create or replace function public.calls_set_attempt()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.origin = 'dialer' and new.gold_record_id is not null and new.attempt is null then
    new.attempt := 1 + (select count(*) from public.calls k
                         where k.gold_record_id = new.gold_record_id and k.origin = 'dialer' and k.started_at < new.started_at);
  end if;
  return new;
end $$;

drop trigger if exists calls_set_attempt on public.calls;
create trigger calls_set_attempt before insert on public.calls for each row execute function public.calls_set_attempt();

update public.calls k set attempt = r.n
  from (select call_id, row_number() over (partition by gold_record_id order by started_at) as n
          from public.calls where origin = 'dialer' and gold_record_id is not null) r
 where k.call_id = r.call_id and k.attempt is distinct from r.n;
create index if not exists calls_attempt_idx on public.calls (attempt) where origin = 'dialer';
