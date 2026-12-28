-- One bot note per contact (Guy, 28.12): Amit filters the Excel by the note's status number, and a contact with
-- several bot lines ("7 לא ענה" ... then "5 נציג יחזור") showed more than one status. Now each write REPLACES the
-- bot's lines with one final line: the status number, what happened, and the calls so far (date + how each ended),
-- so nothing of the history is lost. Lines that are not the bot's (the reps', Gold's) are kept as they are.

-- what a call ended with, in a few words
create or replace function public.bot_call_label(p_outcome text, p_answered boolean, p_transcript jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select case p_outcome
    when 'LINK_SENT' then 'נשלח קישור'
    when 'CALLBACK' then 'נקבעה שיחה חוזרת'
    when 'HOT_LEAD' then 'הועבר לנציג'
    when 'DO_NOT_CALL' then 'ביקש הסרה'
    when 'VOICEMAIL' then 'תא קולי'
    when 'NOT_INTERESTED' then 'לא מעוניין'
    when 'COMPANY' then 'רכישה דרך החברה'
    when 'ALREADY_REGISTERED' then 'כבר רשום'
    when 'WRONG_NUMBER' then 'מספר שגוי'
    else case
      when exists (select 1 from jsonb_array_elements(case when jsonb_typeof(p_transcript) = 'array' then p_transcript else '[]'::jsonb end) e
                    where e->>'role' = 'user') then 'דיבר, בלי תוצאה'
      when p_answered then 'הרים ושתק'
      else 'לא ענה'
    end
  end
$$;

-- "27.12 לא ענה · 29.12 נשלח קישור"
create or replace function public.bot_calls_history(p_id text)
returns text
language sql
stable
set search_path = ''
as $$
  select string_agg(to_char(started_at at time zone 'Asia/Jerusalem', 'DD.MM') || ' ' ||
                    public.bot_call_label(outcome, answered, transcript), ' · ' order by started_at)
    from public.calls
   where gold_record_id = p_id
$$;

-- the notes without the bot's lines
create or replace function public.bot_notes_without_bot(p_notes text)
returns text
language sql
immutable
set search_path = ''
as $$
  select nullif(btrim(coalesce(string_agg(l, E'\n' order by n), ''), E'\n '), '')
    from regexp_split_to_table(coalesce(p_notes, ''), E'\n') with ordinality t(l, n)
   where l !~ '^\[(הערת|סיכום) הבוט\]'
$$;

-- the one bot line: "[הערת הבוט] 28.12.2026 10:05 – 5 נציג יחזור – <note> · שיחות עד כה: ..."
create or replace function public.bot_final_note(p_id text, p_status public.contact_status, p_note text, p_at timestamptz)
returns text
language sql
stable
set search_path = ''
as $$
  select '[הערת הבוט] ' || to_char(p_at at time zone 'Asia/Jerusalem', 'DD.MM.YYYY HH24:MI') || ' – ' ||
         concat_ws(' – ', coalesce(public.bot_note_category_of(p_status, p_note),
                                   case when p_status = 'queued' then '7 לא ענה' end),
                   nullif(trim(regexp_replace(p_note, '[\r\n]+', ' ', 'g')), '')) ||
         coalesce(' · שיחות עד כה: ' || public.bot_calls_history(p_id), '')
$$;

create or replace function public.bot_write_gold(p_id text, p_status public.contact_status, p_note text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  update public.contacts
     set notes = concat_ws(E'\n', public.bot_notes_without_bot(notes), public.bot_final_note(p_id, p_status, p_note, now())),
         status = coalesce(public.gold_status_text(p_status), status)
   where gold_record_id = p_id;
  update public.bot_state set gold_changed_at = now() where gold_record_id = p_id;
end $$;

-- a long call summary goes into the same line (notes.ts summarizeIfLong), not a line of its own
create or replace function public.bot_append_summary(p_id text, p_text text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if coalesce(trim(p_text), '') = '' then return; end if;
  update public.contacts
     set notes = concat_ws(E'\n', public.bot_notes_without_bot(notes),
                           (select string_agg(l, ' ') from regexp_split_to_table(notes, E'\n') l where l ~ '^\[הערת הבוט\]')
                           || ' · סיכום: ' || regexp_replace(p_text, '[\r\n]+', ' ', 'g'))
   where gold_record_id = p_id and notes ~ '(^|\n)\[הערת הבוט\]';
end $$;
