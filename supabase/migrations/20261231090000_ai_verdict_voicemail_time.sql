-- The after-call verdict, two more cases (Guy, 28.12):
--   voicemail  - the bot talked to a voicemail it didn't recognize (Israeli voicemail reads the dialed number): the call
--                was counted as answered. Now it is marked VOICEMAIL / not answered, and the retry stands.
--   a time     - "נציג יחזור ביום רביעי ב-10:50" was said but no tool recorded it: the rep task gets the time. A time
--                asked for counts as interest (a callback request), unless the customer declined.
drop function if exists public.bot_ai_verdict(text, text, text);
create or replace function public.bot_ai_verdict(p_call_id text, p_verdict text, p_note text default null,
                                                 p_callback_at timestamptz default null)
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
  v_verdict text := p_verdict;
  v_when text := to_char(p_callback_at at time zone 'Asia/Jerusalem', 'DD.MM HH24:MI');
begin
  select gold_record_id, outcome into v_id, v_outcome from public.calls where call_id = p_call_id;
  if v_id is null then return null; end if;
  select call_id into v_latest from public.calls where gold_record_id = v_id order by started_at desc limit 1;
  if v_latest is distinct from p_call_id then return null; end if;
  select * into v_state from public.bot_state where gold_record_id = v_id for update;
  -- closed by this call's end (the streak's last attempt), not by a tool in it
  v_closed := v_state.bot_status = 'closed_max_attempts' and v_outcome is null;
  if v_state.bot_status <> 'queued' and not v_closed then return v_state.bot_status::text; end if;

  if v_verdict = 'voicemail' then
    update public.calls set answered = false, outcome = 'VOICEMAIL', reason = 'voicemail' where call_id = p_call_id;
    update public.bot_state s
       set ever_answered = exists (select 1 from public.calls k where k.gold_record_id = v_id and k.answered and k.call_id <> p_call_id)
     where s.gold_record_id = v_id;
    perform public.bot_write_gold(v_id, v_state.bot_status,
      case when v_closed then 'ענה תא קולי – נסגר אחרי כל הניסיונות' else 'ענה תא קולי – ניסיון נוסף' end);
    return 'voicemail';
  end if;

  -- a time asked for or promised is a callback request: interest
  if p_callback_at is not null and v_verdict = 'unclear' then v_verdict := 'interested'; end if;

  if v_verdict = 'interested' then
    insert into public.rep_tasks (gold_record_id, call_id, reason, note, callback_at)
    values (v_id, p_call_id, 'interest', concat_ws(' · ', v_note, 'לחזור ב-' || v_when), p_callback_at);
    update public.bot_state set bot_status = 'hot_lead', next_call_at = null where gold_record_id = v_id;
    update public.calls set outcome = 'HOT_LEAD', reason = 'interest' where call_id = p_call_id;
    perform public.bot_write_gold(v_id, 'hot_lead', 'התעניין והשיחה נקטעה – נציג יחזור' || coalesce(' ב-' || v_when, '') || coalesce(' · ' || v_note, ''));
    return 'hot_lead';
  elsif v_verdict = 'not_interested' then
    update public.calls set outcome = 'NOT_INTERESTED', reason = 'not_interested' where call_id = p_call_id;
    if v_closed then return 'closed_max_attempts'; end if;
    update public.bot_state set bot_status = 'closed_max_attempts', next_call_at = null where gold_record_id = v_id;
    perform public.bot_write_gold(v_id, 'closed_max_attempts', 'דיבר וניתק בלי עניין – לא מתקשרים שוב' || coalesce(' · ' || v_note, ''));
    return 'closed_max_attempts';
  end if;
  return v_state.bot_status::text; -- unclear: the retry (or the close) stands
end $$;
revoke execute on function public.bot_ai_verdict(text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.bot_ai_verdict(text, text, text, timestamptz) to service_role;
