-- The contacts screen's "חוזרים אליהם" (Guy, 27.12): everyone the bot already called and will call again, with
-- their attempt, why and the last call; the server spreads them over the business days by the daily retry cap.
create or replace function public.bot_retry_queue(p_today_start timestamptz, p_courses text[] default null)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with q as (
    select s.gold_record_id as id, row_number() over (order by s.next_call_at nulls first, s.gold_record_id) as n
      from public.bot_state s
      join public.contacts c on c.gold_record_id = s.gold_record_id
     where s.bot_status = 'queued'
       and s.gold_record_id not like 'TEST-%'
       and (coalesce(cardinality(p_courses), 0) = 0 or trim(c.requested_course) = any (p_courses))
  ),
  today as (
    select count(*) as calls,
           count(*) filter (where exists (select 1 from public.calls e
                                           where e.gold_record_id = k.gold_record_id and e.started_at < k.started_at)) as retries
      from public.calls k
     where k.origin = 'dialer' and k.started_at >= p_today_start
  )
  select jsonb_build_object(
    'calls_today', (select calls from today),
    'retries_today', (select retries from today),
    'daily_limit', (select daily_limit from public.dialer_control limit 1),
    'items', public.bot_plan_items(coalesce((select array_agg(id order by n) from q), '{}'),
                                   coalesce((select array_agg('retry'::text order by n) from q), '{}'),
                                   coalesce((select array_agg(n order by n) from q), '{}')))
$$;

revoke execute on function public.bot_retry_queue(timestamptz, text[]) from public, anon, authenticated;
grant execute on function public.bot_retry_queue(timestamptz, text[]) to service_role;
