-- One truth everywhere (Guy, 27.12): the AI's verdict on a call (bot_ai_verdict - the server's check and the daily
-- review) also writes that call's outcome, as a tool in the call does (bot_tool_event). The overview counts calls'
-- outcomes ("הביעו עניין", "לא מעוניין"); without it a rep task had no lead in the overview.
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
    update public.calls set outcome = 'HOT_LEAD', reason = 'interest' where call_id = p_call_id;
    perform public.bot_write_gold(v_id, 'hot_lead', 'התעניין והשיחה נקטעה – נציג יחזור' || coalesce(' · ' || v_note, ''));
    return 'hot_lead';
  elsif p_verdict = 'not_interested' then
    update public.bot_state set bot_status = 'closed_max_attempts', next_call_at = null where gold_record_id = v_id;
    update public.calls set outcome = 'NOT_INTERESTED', reason = 'not_interested' where call_id = p_call_id;
    perform public.bot_write_gold(v_id, 'closed_max_attempts', 'דיבר וניתק בלי עניין – לא מתקשרים שוב' || coalesce(' · ' || v_note, ''));
    return 'closed_max_attempts';
  end if;
  return v_state.bot_status::text; -- unclear: the retry stands
end $$;

-- the calls decided so far (27.12): their outcome as their contact's verdict
update public.calls k set outcome = 'HOT_LEAD', reason = 'interest'
  from public.rep_tasks t
 where t.call_id = k.call_id and t.reason = 'interest' and k.outcome is null;
update public.calls k set outcome = 'NOT_INTERESTED', reason = 'not_interested'
  from public.bot_state s, public.contacts c
 where s.gold_record_id = k.gold_record_id and c.gold_record_id = k.gold_record_id
   and s.bot_status = 'closed_max_attempts' and k.outcome is null and c.notes like '%דיבר וניתק בלי עניין%'
   and k.call_id = (select call_id from public.calls e where e.gold_record_id = k.gold_record_id order by started_at desc limit 1);
