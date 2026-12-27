-- The last attempt (Guy, 27.12): a customer who talked, showed interest and hung up on the streak's last call was
-- closed ("לא ענה") by bot_call_ended before the AI read the call, and the verdict did nothing - a lead lost. Now a
-- contact closed by that very call (its latest, no tool result) takes the verdict too: interest -> a rep task;
-- no interest -> the call's outcome only (it stays closed). The server runs the verdict after the call's end, always.
create or replace function public.bot_ai_verdict(p_call_id text, p_verdict text, p_note text default null)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_id text;
  v_outcome text;
  v_state public.bot_state;
  v_latest text;
  v_note text := nullif(trim(p_note), '');
  v_closed boolean;
begin
  select gold_record_id, outcome into v_id, v_outcome from public.calls where call_id = p_call_id;
  if v_id is null then return null; end if;
  select call_id into v_latest from public.calls where gold_record_id = v_id order by started_at desc limit 1;
  if v_latest is distinct from p_call_id then return null; end if;
  select * into v_state from public.bot_state where gold_record_id = v_id for update;
  -- closed by this call's end (the streak's last attempt), not by a tool in it
  v_closed := v_state.bot_status = 'closed_max_attempts' and v_outcome is null;
  if v_state.bot_status <> 'queued' and not v_closed then return v_state.bot_status::text; end if;

  if p_verdict = 'interested' then
    insert into public.rep_tasks (gold_record_id, call_id, reason, note) values (v_id, p_call_id, 'interest', v_note);
    update public.bot_state set bot_status = 'hot_lead', next_call_at = null where gold_record_id = v_id;
    update public.calls set outcome = 'HOT_LEAD', reason = 'interest' where call_id = p_call_id;
    perform public.bot_write_gold(v_id, 'hot_lead', 'התעניין והשיחה נקטעה – נציג יחזור' || coalesce(' · ' || v_note, ''));
    return 'hot_lead';
  elsif p_verdict = 'not_interested' then
    update public.calls set outcome = 'NOT_INTERESTED', reason = 'not_interested' where call_id = p_call_id;
    if v_closed then return 'closed_max_attempts'; end if;
    update public.bot_state set bot_status = 'closed_max_attempts', next_call_at = null where gold_record_id = v_id;
    perform public.bot_write_gold(v_id, 'closed_max_attempts', 'דיבר וניתק בלי עניין – לא מתקשרים שוב' || coalesce(' · ' || v_note, ''));
    return 'closed_max_attempts';
  end if;
  return v_state.bot_status::text; -- unclear: the retry (or the close) stands
end $$;
