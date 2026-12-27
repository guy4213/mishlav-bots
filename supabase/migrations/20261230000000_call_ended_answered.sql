-- A contact's call is "answered" when the customer said something (Guy, 27.12): until now only a tool did it, so a
-- customer who talked and hung up mid-call ("לא", "זום", "לא" - 58 s) stayed "לא ענה" in the overview and in Gold.
-- The server says whether the customer spoke (the transcript has their lines); a voicemail or a wrong number is not
-- an answer (the greeting is transcribed as the caller's words). Like a tool's answer: the no-answer streak starts
-- over and ever_answered is set; a call without a result then reads "השיחה נגמרה בלי תוצאה".
drop function if exists public.bot_call_ended(text, integer, timestamptz[], integer, integer);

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

  if coalesce(p_answered, false) and not coalesce(v_answered, false)
     and coalesce(v_outcome, '') <> 'VOICEMAIL' and coalesce(v_reason, '') not in ('voicemail', 'wrong_number') then
    v_answered := true;
    update public.calls set answered = true where call_id = p_call_id;
    update public.bot_state set no_answer_streak = 0, ever_answered = true where gold_record_id = v_id;
    v_state.no_answer_streak := 0;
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
