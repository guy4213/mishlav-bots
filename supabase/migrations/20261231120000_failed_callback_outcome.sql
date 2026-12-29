-- A failed callback that goes to a rep: its call is marked HOT_LEAD, so the dashboard's day overview counts it with
-- the leads ("הביעו עניין") - it was counted as "לא ענה" and the two of 29.12 were missing there (Guy, 29.12).
create or replace function public.bot_call_ended(p_call_id text, p_duration_sec integer, p_next_call_at timestamptz[],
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

  -- asked for a callback and the callback didn't happen (no answer, silence, voicemail): a rep, not more bot tries
  if not v_streak_hit and v_state.attempts < p_max_total_calls and (v_state.callback_at is null or not v_no_result) then
    v_new := 'queued';
    v_note := case when v_outcome = 'VOICEMAIL' then 'לא ענה (תא קולי)'
                   when v_answered then 'השיחה נגמרה בלי תוצאה'
                   else 'לא ענה' end;
  elsif v_state.callback_at is not null then
    v_new := 'hot_lead';
    v_note := case when v_state.attempts >= p_max_total_calls then p_max_total_calls || ' שיחות בלי סגירה – נציג יחזור'
                   else 'ביקש שנחזור, לא ענה לשיחה החוזרת של הבוט – נציג יחזור' end;
    insert into public.rep_tasks (gold_record_id, call_id, reason, note, callback_at)
    values (v_id, p_call_id, 'unreachable', 'ביקש שנחזור אליו ולא ענה לשיחה החוזרת של הבוט – לחזור אליו',
            case when v_state.callback_at > now() then v_state.callback_at end);
    -- the call itself says it went to a rep: the day's overview counts it with the leads (Guy, 29.12)
    update public.calls set outcome = 'HOT_LEAD' where call_id = p_call_id;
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
