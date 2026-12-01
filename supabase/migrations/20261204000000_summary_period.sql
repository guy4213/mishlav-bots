-- The overview by period (Guy, 1.12): today / this week / this month / all time / a range the user picks. The calls'
-- numbers ("today" in the result, kept for the old server) count dialer calls from p_day_start up to p_until (null:
-- up to now). The funnel and the queue are the contacts as they are now, whatever the period.
-- The old two-argument function is replaced: a server still calling it with (p_day_start, p_courses) gets this one.
drop function if exists dashboard_summary(timestamptz, text[]);

create function dashboard_summary(p_day_start timestamptz, p_courses text[] default null, p_until timestamptz default null)
returns jsonb
language sql stable set search_path = '' as $$
  with today as (
    select k.outcome, k.answered from public.calls k
     where k.origin = 'dialer' and k.started_at >= p_day_start and (p_until is null or k.started_at < p_until)
  ),
  statuses as (
    select s.bot_status::text as status, count(*)::int as n from public.bot_state s
     where s.gold_record_id not like 'TEST-%' group by s.bot_status
  ),
  dialable as (
    select s.gold_record_id, s.bot_status, s.next_call_at
      from public.bot_state s
      join public.contacts c on c.gold_record_id = s.gold_record_id
     where s.bot_status in ('new', 'queued', 'callback')
       and s.gold_record_id not like 'TEST-%'
       and (coalesce(cardinality(p_courses), 0) = 0 or trim(c.requested_course) = any (p_courses))
  )
  select jsonb_build_object(
    'day_start', p_day_start,
    'until', p_until,
    'today', jsonb_build_object(
      'total', (select count(*) from today),
      'answered', (select count(*) from today where answered),
      'no_result', (select count(*) from today where outcome is null),
      'outcomes', coalesce((select jsonb_object_agg(o.outcome, o.n)
                              from (select outcome, count(*) as n from today where outcome is not null group by outcome) o),
                           '{}'::jsonb),
      'manual_total', (select count(*) from public.calls k
                       where k.origin = 'manual' and k.started_at >= p_day_start and (p_until is null or k.started_at < p_until))
    ),
    'funnel', jsonb_build_object(
      'new', coalesce((select sum(n) from statuses where status = 'new'), 0),
      'in_queue', coalesce((select sum(n) from statuses where status in ('queued', 'callback', 'in_call', 'voicemail', 'no_answer')), 0),
      'handled', coalesce((select sum(n) from statuses where status in ('link_sent', 'hot_lead', 'company', 'human_followup')), 0),
      'closed', coalesce((select sum(n) from statuses
                           where status in ('not_interested', 'already_registered', 'do_not_call', 'wrong_number',
                                            'closed_max_attempts', 'duplicate')), 0)
    ),
    'by_status', coalesce((select jsonb_object_agg(status, n) from statuses), '{}'::jsonb),
    'contacts_total', (select count(*) from public.bot_state s where s.gold_record_id not like 'TEST-%'),
    'dialable_total', (select count(*) from dialable),
    'due_now', (select count(*) from dialable d where d.next_call_at is null or d.next_call_at <= now()),
    'open_rep_tasks', (select count(*) from public.rep_tasks t where not t.done and t.gold_record_id not like 'TEST-%'),
    'next_due', coalesce((select jsonb_agg(jsonb_build_object('gold_record_id', q.gold_record_id, 'full_name', c.full_name,
                                                              'bot_status', s.bot_status, 'next_call_at', s.next_call_at)
                                           order by q.n)
                            from public.bot_queue(now(), p_courses, 5) with ordinality as q(gold_record_id, due, n)
                            join public.contacts c on c.gold_record_id = q.gold_record_id
                            join public.bot_state s on s.gold_record_id = q.gold_record_id), '[]'::jsonb)
  )
$$;

revoke execute on function dashboard_summary(timestamptz, text[], timestamptz) from public, anon, authenticated;
grant execute on function dashboard_summary(timestamptz, text[], timestamptz) to service_role;
