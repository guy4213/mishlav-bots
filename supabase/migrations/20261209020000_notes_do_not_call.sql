-- Before dialing, the reps' notes are read (notes-dnc.ts): when they say the customer asked not to be called, the
-- contact is never dialed - it leaves the queue as do_not_call, with a note in Gold (Guy, 9.12). As bot_mark_no_phone.
create function public.bot_mark_do_not_call(p_gold_record_id text, p_note text) returns text
language plpgsql set search_path = '' as $$
declare
  v_new public.contact_status;
begin
  update public.bot_state
     set bot_status = 'do_not_call', next_call_at = null, callback_at = null, last_outcome = 'NOTES_DO_NOT_CALL'
   where gold_record_id = p_gold_record_id and bot_status not in ('in_call', 'do_not_call')
  returning bot_status into v_new;
  if v_new is null then
    return (select s.bot_status::text from public.bot_state s where s.gold_record_id = p_gold_record_id);
  end if;
  perform public.bot_write_gold(p_gold_record_id, v_new, p_note);
  return v_new::text;
end $$;
revoke execute on function public.bot_mark_do_not_call(text, text) from public, anon, authenticated;
grant execute on function public.bot_mark_do_not_call(text, text) to service_role;
