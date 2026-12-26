-- Two more numbered categories in the bot's Gold notes (Guy, 26.12): a contact who didn't answer and a wrong number
-- were written without a number, so filtering the notes by category missed them.
--   7 לא ענה      no answer / voicemail / ended without a result (queued for the next try), closed after the last try
--   8 מספר שגוי   wrong number (moving to the next phone, or none left), an invalid or missing phone
--   "[הערת הבוט] 26.12.2026 10:05 – 7 לא ענה – לא ענה (תא קולי)"
-- A retry keeps the status 'queued', which also follows a wrong number: the category of those comes from the bot's
-- own fixed note (bot_call_ended, bot_tool_event, bot_use_phone), not from the status alone.
-- Only the note's text changes: statuses, dialing and Gold's status field stay as they were.

create or replace function bot_note_category(p_status contact_status) returns text
language sql immutable set search_path = '' as $$
  select case p_status
    when 'do_not_call'         then '1 הסרות'
    when 'not_interested'      then '1 הסרות'
    when 'link_sent'           then '2 קישור רכישה'
    when 'company'             then '3 חברה'
    when 'callback'            then '4 הביעו עניין'
    when 'hot_lead'            then '5 נציג יחזור'
    when 'human_followup'      then '5 נציג יחזור'
    when 'already_registered'  then '6 כבר נרשם'
    when 'closed_max_attempts' then '7 לא ענה'
    when 'wrong_number'        then '8 מספר שגוי'
  end
$$;
revoke execute on function bot_note_category(contact_status) from public, anon, authenticated;
grant execute on function bot_note_category(contact_status) to service_role;

-- the category of one note: by the status, else (a retry, the next phone) by the bot's fixed note
create or replace function bot_note_category_of(p_status contact_status, p_note text) returns text
language sql immutable set search_path = '' as $$
  select coalesce(
    public.bot_note_category(p_status),
    case
      when p_note like 'מספר שגוי%' or p_note like '% לא תקין – מחייגים לטלפון %' then '8 מספר שגוי'
      when p_status = 'queued' and (p_note like 'לא ענה%' or p_note = 'השיחה נגמרה בלי תוצאה') then '7 לא ענה'
    end)
$$;
revoke execute on function bot_note_category_of(contact_status, text) from public, anon, authenticated;
grant execute on function bot_note_category_of(contact_status, text) to service_role;

create or replace function bot_write_gold(p_id text, p_status contact_status, p_note text) returns void
language plpgsql set search_path = '' as $$
begin
  update public.contacts
     set notes = concat_ws(E'\n', nullif(notes, ''),
                           public.bot_note(concat_ws(' – ', public.bot_note_category_of(p_status, p_note), p_note))),
         status = coalesce(public.gold_status_text(p_status), status)
   where gold_record_id = p_id;
  update public.bot_state set gold_changed_at = now() where gold_record_id = p_id;
end $$;
