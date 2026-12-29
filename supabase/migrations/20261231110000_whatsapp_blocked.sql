-- A customer Texter refuses (they unsubscribed from Mishlav's WhatsApp messages): remembered on the contact, so the
-- next call's bot knows from the start and doesn't offer the list on WhatsApp (Guy, 29.12: "אני שולחת עכשיו" and then
-- "אי אפשר לשלוח" to a customer blocked in Texter).
alter table public.bot_state add column if not exists whatsapp_blocked boolean not null default false;

create or replace function public.bot_whatsapp_blocked(p_call_id text)
returns void
language sql
set search_path = ''
as $$
  update public.bot_state s set whatsapp_blocked = true
    from public.calls k
   where k.call_id = p_call_id and s.gold_record_id = k.gold_record_id
$$;

revoke execute on function public.bot_whatsapp_blocked(text) from public, anon, authenticated;
grant execute on function public.bot_whatsapp_blocked(text) to service_role;
