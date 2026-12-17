-- The same call booking a rep again (the caller corrected the time after the closing, Guy 17.12): the new task
-- replaces the call's open one - never two rep tasks for one call. An open question (reason 'other') is its own task.
do $$
declare
  d text := pg_get_functiondef('public.bot_tool_event'::regproc);
  ins text := '    insert into public.rep_tasks (gold_record_id, call_id, reason, callback_at, note)';
begin
  if position('the new task replaces the open one' in d) > 0 then return; end if;
  if position(ins in d) = 0 then raise exception 'bot_tool_event: rep_tasks insert not found'; end if;
  d := replace(d, ins,
    '    -- the same call booked again (the caller corrected the time): the new task replaces the open one' || chr(10) ||
    '    if v_reason <> ''other'' then' || chr(10) ||
    '      delete from public.rep_tasks where call_id = p_call_id and not coalesce(done, false) and reason is distinct from ''other'';' || chr(10) ||
    '    end if;' || chr(10) || ins);
  execute d;
end $$;
