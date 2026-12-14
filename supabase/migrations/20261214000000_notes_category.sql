-- Every bot line in Gold's notes starts with the contact's status as a numbered category, so Mishlav can filter
-- the notes in Excel (Guy, 14.12):
--   1 הסרות  (do_not_call, not_interested)   2 קישור רכישה (link_sent)   3 חברה (company)
--   4 הביעו עניין (callback)   5 נציג יחזור (hot_lead, human_followup)   6 כבר נרשם (already_registered)
-- Any other status (queued, wrong_number, closed_max_attempts, duplicate, ...) - no category.
--   "[הערת הבוט] 14.12.2026 10:05 – 2 קישור רכישה – נשלח קישור לרכישה: ..."
-- The summary line (bot_append_summary) gets the contact's current status the same way.
-- Only the note's text changes: statuses, dialing and Gold's status field stay as they were.

create or replace function bot_note_category(p_status contact_status) returns text
language sql immutable set search_path = '' as $$
  select case p_status
    when 'do_not_call'        then '1 הסרות'
    when 'not_interested'     then '1 הסרות'
    when 'link_sent'          then '2 קישור רכישה'
    when 'company'            then '3 חברה'
    when 'callback'           then '4 הביעו עניין'
    when 'hot_lead'           then '5 נציג יחזור'
    when 'human_followup'     then '5 נציג יחזור'
    when 'already_registered' then '6 כבר נרשם'
  end
$$;
revoke execute on function bot_note_category(contact_status) from public, anon, authenticated;
grant execute on function bot_note_category(contact_status) to service_role;

create or replace function bot_write_gold(p_id text, p_status contact_status, p_note text) returns void
language plpgsql set search_path = '' as $$
begin
  update public.contacts
     set notes = concat_ws(E'\n', nullif(notes, ''),
                           public.bot_note(concat_ws(' – ', public.bot_note_category(p_status), p_note))),
         status = coalesce(public.gold_status_text(p_status), status)
   where gold_record_id = p_id;
  update public.bot_state set gold_changed_at = now() where gold_record_id = p_id;
end $$;

create or replace function bot_append_summary(p_id text, p_text text) returns void
language plpgsql set search_path = '' as $$
declare
  v_category text;
begin
  if coalesce(trim(p_text), '') = '' then return; end if;
  select public.bot_note_category(s.bot_status) into v_category from public.bot_state s where s.gold_record_id = p_id;
  update public.contacts
     set notes = concat_ws(E'\n', nullif(notes, ''),
                           '[סיכום הבוט] ' || to_char(now() at time zone 'Asia/Jerusalem', 'DD.MM.YYYY HH24:MI') || ' – '
                           || concat_ws(' – ', v_category, regexp_replace(p_text, '[\r\n]+', ' ', 'g')))
   where gold_record_id = p_id;
  update public.bot_state set gold_changed_at = now() where gold_record_id = p_id;
end $$;
