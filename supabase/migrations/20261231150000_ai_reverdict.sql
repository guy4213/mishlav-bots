-- The status checked again once the call's transcript was made again from the recording (better-transcript.ts).
-- During the call Gemini Live may hear the customer wrong: 31.12, "כן, בטח, תשלחי לי" was heard as "אני לא יודע",
-- the call closed as not interested, and the recording's transcript (right) changed nothing (Guy: the status should
-- come from the better transcript). Only a "not interested" this call left is reopened, and only when the AI reads
-- interest in the better transcript: a rep calls back (as bot_ai_verdict's interested). Anything else stays.
create or replace function public.bot_ai_reverdict(p_call_id text, p_note text default null,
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
  v_when text := to_char(p_callback_at at time zone 'Asia/Jerusalem', 'DD.MM HH24:MI');
begin
  select gold_record_id, outcome into v_id, v_outcome from public.calls where call_id = p_call_id;
  if v_id is null or v_outcome is distinct from 'NOT_INTERESTED' then return null; end if;
  -- a later call wins
  select call_id into v_latest from public.calls where gold_record_id = v_id order by started_at desc limit 1;
  if v_latest is distinct from p_call_id then return null; end if;
  select * into v_state from public.bot_state where gold_record_id = v_id for update;
  -- only the close this call made (the bot's not_interested, or the AI's on the live transcript)
  if v_state.bot_status not in ('not_interested', 'closed_max_attempts') then return v_state.bot_status::text; end if;

  insert into public.rep_tasks (gold_record_id, call_id, reason, note, callback_at)
  values (v_id, p_call_id, 'interest',
          concat_ws(' · ', v_note, 'הבוט שמע לא נכון בשיחה – לפי ההקלטה יש עניין', 'לחזור ב-' || v_when), p_callback_at);
  update public.bot_state set bot_status = 'hot_lead', next_call_at = null where gold_record_id = v_id;
  update public.calls set outcome = 'HOT_LEAD', reason = 'interest' where call_id = p_call_id;
  perform public.bot_write_gold(v_id, 'hot_lead',
    'לפי הקלטת השיחה יש עניין (הבוט שמע לא נכון) – נציג יחזור' || coalesce(' ב-' || v_when, '') || coalesce(' · ' || v_note, ''));
  return 'hot_lead';
end $$;
revoke execute on function public.bot_ai_reverdict(text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.bot_ai_reverdict(text, text, timestamptz) to service_role;
