-- Room for the day's repeat calls (Guy, 27.12): the retries of a morning's calls are due in the afternoon (the other
-- half of the day), but by then the dialer had reached its daily limit with new contacts - no retry was ever called.
-- Now a new contact is dialed only while the day keeps room for the callbacks and the retries due by its end (the
-- retries under the day's cap): e.g. 60 new in the morning, the 20 retries from 13:00.
create or replace function public.bot_next_due_for(p_now timestamptz, p_skip text[] default '{}', p_courses text[] default null,
                                                   p_day_start timestamptz default null, p_retry_limit integer default null,
                                                   p_retry_every integer default null)
returns table (gold_record_id text, bot_status public.contact_status, next_call_at timestamptz)
language sql
stable
set search_path = ''
as $$
  with today as (
    select count(*) as calls,
           count(*) filter (where exists (select 1 from public.calls e
                                           where e.gold_record_id = k.gold_record_id and e.started_at < k.started_at)) as retries
      from public.calls k
     where p_day_start is not null and k.origin = 'dialer' and k.started_at >= p_day_start
  ),
  dialable as (
    select s.gold_record_id, s.bot_status, s.next_call_at
      from public.bot_state s
      join public.contacts c on c.gold_record_id = s.gold_record_id
     where s.bot_status in ('new', 'queued', 'callback')
       and s.gold_record_id not like 'TEST-%'
       and not (s.gold_record_id = any (coalesce(p_skip, '{}')))
       and (coalesce(cardinality(p_courses), 0) = 0 or trim(c.requested_course) = any (p_courses))
  ),
  turn as (
    select (p_retry_limit is null or t.retries < p_retry_limit) as retry_ok,
           (p_retry_every is null or (t.retries + 1) * p_retry_every <= t.calls + 1) as retry_turn,
           -- the day's limit against the calls made and the ones it must keep room for
           (p_day_start is null or l.daily_limit is null
            or t.calls
               + (select count(*) from dialable d
                   where d.bot_status = 'callback' and d.next_call_at < p_day_start + interval '1 day')
               + least(greatest(coalesce(p_retry_limit, 100000) - t.retries, 0),
                       (select count(*) from dialable d
                         where d.bot_status = 'queued' and (d.next_call_at is null or d.next_call_at < p_day_start + interval '1 day')))
               < l.daily_limit) as new_ok
      from today t
      left join (select daily_limit from public.dialer_control limit 1) l on true
  )
  select d.gold_record_id, d.bot_status, d.next_call_at
    from dialable d
    cross join turn
   where (d.next_call_at is null or d.next_call_at <= p_now)
     and (d.bot_status <> 'queued' or turn.retry_ok)
     and (d.bot_status <> 'new' or turn.new_ok)
   order by case when d.bot_status = 'callback' then 0
                 when d.bot_status = 'queued' and turn.retry_turn then 1
                 when d.bot_status = 'new' then 2
                 else 3 end,
            d.next_call_at nulls last,
            d.gold_record_id
   limit 1
$$;
