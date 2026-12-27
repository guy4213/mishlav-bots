-- The pilot's retry cadence (Guy, 27.12, replaces 20261231000000_retry_rules: a pickup in silence is not "not
-- interested" - we don't know why they hung up, so they are not lost).
--
-- 1. bot_call_ended: a call without a result (no answer, busy, voicemail, picked up in silence, or talked and hung
--    up) is retried: up to no_answer_streak_max calls, at the times the server computes (growing gaps, the other
--    half of the day). A pickup no longer restarts the streak (it did, so one person was called up to 8 times).
--    The streak's end: closed ("לא ענה"); a rep only for a customer who asked us to call back (callback_at).
--    After a call where the customer talked, the server's AI check decides (bot_ai_verdict): interest -> a rep,
--    no interest -> closed; until then (or if it fails) the retry stands, so no lead is lost.
-- 2. bot_next_due_for: callbacks first; then every p_retry_every-th call a due retry, at most p_retry_limit a day
--    (since p_day_start); the rest new contacts (27.12: 75 of the next day's 80 were retries). With no new contact
--    due, a due retry goes anyway (still under the cap).
-- 3. bot_ai_verdict: the AI's reading of a talked call without a result.
-- 4. ai_reviews: the daily review of the day's calls (a scheduled Claude session) - one row a day.
drop function if exists public.bot_call_ended(text, integer, timestamptz[], integer, integer, boolean);

create function public.bot_call_ended(p_call_id text, p_duration_sec integer, p_next_call_at timestamptz[],
                                      p_no_answer_streak_max integer, p_max_total_calls integer,
                                      p_answered boolean default false)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_id text;
  v_outcome text;
  v_reason text;
  v_answered boolean;
  v_state public.bot_state;
  v_no_result boolean;
  v_streak int;
  v_streak_hit boolean;
  v_new public.contact_status;
  v_note text;
begin
  update public.calls set duration_sec = p_duration_sec where call_id = p_call_id
  returning gold_record_id, outcome, reason, answered into v_id, v_outcome, v_reason, v_answered;
  if v_id is null then return null; end if;
  select * into v_state from public.bot_state where gold_record_id = v_id for update;

  -- picked up (not a voicemail / wrong number): answered, in the overview and in Gold
  if coalesce(p_answered, false) and not coalesce(v_answered, false)
     and coalesce(v_outcome, '') <> 'VOICEMAIL' and coalesce(v_reason, '') not in ('voicemail', 'wrong_number') then
    v_answered := true;
    update public.calls set answered = true where call_id = p_call_id;
    update public.bot_state set ever_answered = true where gold_record_id = v_id;
    v_state.ever_answered := true;
  end if;

  v_no_result := v_state.bot_status = 'in_call';
  if not v_no_result and not (v_state.bot_status in ('queued', 'callback') and v_state.attempts >= p_max_total_calls) then
    return v_state.bot_status::text;
  end if;
  v_streak := v_state.no_answer_streak + case when v_no_result then 1 else 0 end;
  v_streak_hit := v_streak >= p_no_answer_streak_max;

  if not v_streak_hit and v_state.attempts < p_max_total_calls then
    v_new := 'queued';
    v_note := case when v_outcome = 'VOICEMAIL' then 'לא ענה (תא קולי)'
                   when v_answered then 'השיחה נגמרה בלי תוצאה'
                   else 'לא ענה' end;
  elsif v_state.callback_at is not null then
    v_new := 'hot_lead';
    v_note := case when v_streak_hit then 'ביקש שנחזור, לא הצלחנו להשיג אותו – נציג יחזור'
                   else p_max_total_calls || ' שיחות בלי סגירה – נציג יחזור' end;
    insert into public.rep_tasks (gold_record_id, call_id, reason, callback_at)
    values (v_id, p_call_id, 'unreachable', case when v_state.callback_at > now() then v_state.callback_at end);
  else
    v_new := 'closed_max_attempts';
    v_note := case when v_streak_hit then v_streak || ' ניסיונות בלי תוצאה – נסגר'
                   else p_max_total_calls || ' שיחות בלי תוצאה – נסגר' end;
  end if;

  update public.bot_state
     set bot_status = v_new,
         no_answer_streak = v_streak,
         next_call_at = case when v_new = 'queued'
                          then coalesce(p_next_call_at[v_streak], p_next_call_at[cardinality(p_next_call_at)], now())
                        end,
         last_outcome = case when v_no_result then coalesce(v_outcome, 'NO_RESULT') else last_outcome end
   where gold_record_id = v_id;
  perform public.bot_write_gold(v_id, v_new, v_note);
  return v_new::text;
end $$;

revoke execute on function public.bot_call_ended(text, integer, timestamptz[], integer, integer, boolean) from public, anon, authenticated;
grant execute on function public.bot_call_ended(text, integer, timestamptz[], integer, integer, boolean) to service_role;

drop function if exists public.bot_next_due_for(timestamptz, text[], text[], timestamptz, integer);

create function public.bot_next_due_for(p_now timestamptz, p_skip text[] default '{}', p_courses text[] default null,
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
  turn as (
    select (p_retry_limit is null or t.retries < p_retry_limit) as retry_ok,
           (p_retry_every is null or (t.retries + 1) * p_retry_every <= t.calls + 1) as retry_turn
      from today t
  )
  select s.gold_record_id, s.bot_status, s.next_call_at
    from public.bot_state s
    join public.contacts c on c.gold_record_id = s.gold_record_id
    cross join turn
   where s.bot_status in ('new', 'queued', 'callback')
     and s.gold_record_id not like 'TEST-%'
     and (s.next_call_at is null or s.next_call_at <= p_now)
     and not (s.gold_record_id = any (coalesce(p_skip, '{}')))
     and (coalesce(cardinality(p_courses), 0) = 0 or trim(c.requested_course) = any (p_courses))
     and (s.bot_status <> 'queued' or turn.retry_ok)
   order by case when s.bot_status = 'callback' then 0
                 when s.bot_status = 'queued' and turn.retry_turn then 1
                 when s.bot_status = 'new' then 2
                 else 3 end,
            s.next_call_at nulls last,
            s.gold_record_id
   limit 1
$$;

revoke execute on function public.bot_next_due_for(timestamptz, text[], text[], timestamptz, integer, integer) from public, anon, authenticated;
grant execute on function public.bot_next_due_for(timestamptz, text[], text[], timestamptz, integer, integer) to service_role;

-- 'interest': a rep calls a customer the AI check found interested (the bot ended without a result)
create or replace function public.rep_reason_he(p_reason text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case p_reason
    when 'wants_human'      then 'רוצה לדבר עם נציג'
    when 'pay_via_rep'      then 'תשלום דרך נציג'
    when 'company_purchase' then 'רכישה דרך החברה'
    when 'discount_request' then 'בקשת הנחה'
    when 'course_interest'  then 'מתעניין בקורס'
    when 'other'            then 'שאלה פתוחה'
    when 'unreachable'      then 'ביקש שנחזור ולא השגנו'
    when 'interest'         then 'התעניין, השיחה נקטעה'
    else 'אחר'
  end
$$;

-- The AI's reading of a call where the customer talked and the bot ended without a result. Only while the contact
-- is still waiting for that call's retry (a later call, a tool or a person's change wins).
create or replace function public.bot_ai_verdict(p_call_id text, p_verdict text, p_note text default null)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_id text;
  v_state public.bot_state;
  v_latest text;
  v_note text := nullif(trim(p_note), '');
begin
  select gold_record_id into v_id from public.calls where call_id = p_call_id;
  if v_id is null then return null; end if;
  select call_id into v_latest from public.calls where gold_record_id = v_id order by started_at desc limit 1;
  if v_latest is distinct from p_call_id then return null; end if;
  select * into v_state from public.bot_state where gold_record_id = v_id for update;
  if v_state.bot_status <> 'queued' then return v_state.bot_status::text; end if;

  if p_verdict = 'interested' then
    insert into public.rep_tasks (gold_record_id, call_id, reason, note) values (v_id, p_call_id, 'interest', v_note);
    update public.bot_state set bot_status = 'hot_lead', next_call_at = null where gold_record_id = v_id;
    perform public.bot_write_gold(v_id, 'hot_lead', 'התעניין והשיחה נקטעה – נציג יחזור' || coalesce(' · ' || v_note, ''));
    return 'hot_lead';
  elsif p_verdict = 'not_interested' then
    update public.bot_state set bot_status = 'closed_max_attempts', next_call_at = null where gold_record_id = v_id;
    perform public.bot_write_gold(v_id, 'closed_max_attempts', 'דיבר וניתק בלי עניין – לא מתקשרים שוב' || coalesce(' · ' || v_note, ''));
    return 'closed_max_attempts';
  end if;
  return v_state.bot_status::text; -- unclear: the retry stands
end $$;

revoke execute on function public.bot_ai_verdict(text, text, text) from public, anon, authenticated;
grant execute on function public.bot_ai_verdict(text, text, text) to service_role;

create table if not exists public.ai_reviews (
  day date primary key,
  started_at timestamptz not null default now(),
  done_at timestamptz,
  summary text
);
alter table public.ai_reviews enable row level security;
