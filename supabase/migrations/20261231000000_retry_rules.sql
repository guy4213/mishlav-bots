-- The pilot's retry rules (Guy, 27.12: "call new people; only those who really didn't answer get called again").
--
-- 1. bot_call_ended: picked up and hung up without a result (in silence at the opening, or mid-pitch) -> closed at
--    once, never called again ("ענה וניתק"). Until now the pickup restarted the no-answer streak, so the same person
--    was called up to max_total_calls times, every few hours. A callback the customer asked for keeps the old way.
-- 2. bot_next_due_for: at most p_retry_limit repeat calls a day (a contact's 2nd call on, since p_day_start); the rest
--    of the day goes to new contacts (27.12: 75 of the next day's 80 were retries). Callbacks are never held back.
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

  if v_no_result and coalesce(v_answered, false) and v_state.callback_at is null then
    -- picked up and hung up without a result: not called again
    update public.bot_state
       set bot_status = 'closed_max_attempts', next_call_at = null, last_outcome = coalesce(v_outcome, 'NO_RESULT')
     where gold_record_id = v_id;
    perform public.bot_write_gold(v_id, 'closed_max_attempts', 'ענה וניתק בלי תוצאה – לא מתקשרים שוב');
    return 'closed_max_attempts';
  end if;

  v_streak := v_state.no_answer_streak + case when v_no_result then 1 else 0 end;
  v_streak_hit := v_streak >= p_no_answer_streak_max;

  if not v_streak_hit and v_state.attempts < p_max_total_calls then
    v_new := 'queued';
    v_note := case when v_outcome = 'VOICEMAIL' then 'לא ענה (תא קולי)'
                   when v_answered then 'השיחה נגמרה בלי תוצאה'
                   else 'לא ענה' end;
  elsif v_state.ever_answered then
    v_new := 'hot_lead';
    v_note := case when v_streak_hit then 'ביקש שנחזור, לא הצלחנו להשיג אותו – נציג יחזור'
                   else p_max_total_calls || ' שיחות בלי סגירה – נציג יחזור' end;
    insert into public.rep_tasks (gold_record_id, call_id, reason, callback_at)
    values (v_id, p_call_id, 'unreachable', case when v_state.callback_at > now() then v_state.callback_at end);
  else
    v_new := 'closed_max_attempts';
    v_note := case when v_streak_hit then p_no_answer_streak_max || ' ניסיונות בלי מענה – נסגר'
                   else p_max_total_calls || ' שיחות בלי מענה – נסגר' end;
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

drop function if exists public.bot_next_due_for(timestamptz, text[], text[]);

create function public.bot_next_due_for(p_now timestamptz, p_skip text[] default '{}', p_courses text[] default null,
                                        p_day_start timestamptz default null, p_retry_limit integer default null)
returns table (gold_record_id text, bot_status public.contact_status, next_call_at timestamptz)
language sql
stable
set search_path = ''
as $$
  with retries_today as (
    select count(*) as n
      from public.calls k
     where p_retry_limit is not null and k.origin = 'dialer' and k.started_at >= p_day_start
       and exists (select 1 from public.calls e where e.gold_record_id = k.gold_record_id and e.started_at < k.started_at)
  )
  select s.gold_record_id, s.bot_status, s.next_call_at
    from public.bot_state s
    join public.contacts c on c.gold_record_id = s.gold_record_id
   where s.bot_status in ('new', 'queued', 'callback')
     and s.gold_record_id not like 'TEST-%'
     and (s.next_call_at is null or s.next_call_at <= p_now)
     and not (s.gold_record_id = any (coalesce(p_skip, '{}')))
     and (coalesce(cardinality(p_courses), 0) = 0 or trim(c.requested_course) = any (p_courses))
     and (s.bot_status <> 'queued' or p_retry_limit is null or (select n from retries_today) < p_retry_limit)
   order by case s.bot_status when 'callback' then 0 when 'queued' then 1 else 2 end,
            s.next_call_at nulls last,
            s.gold_record_id
   limit 1
$$;

revoke execute on function public.bot_next_due_for(timestamptz, text[], text[], timestamptz, integer) from public, anon, authenticated;
grant execute on function public.bot_next_due_for(timestamptz, text[], text[], timestamptz, integer) to service_role;
