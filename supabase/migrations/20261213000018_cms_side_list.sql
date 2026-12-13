-- 🚫 Side list (13.12.2026, owner): a clicker can mark that a customer can't be reached on one channel
-- (email / SMS / WhatsApp). That channel's flow then stops for them (send.js: no click, no timer; Round 2 follows email)
-- and they show on the channel's side list until a clicker puts them back.
-- Additive only: nullable columns, no defaults, one toggle RPC. No customer rows are read or changed by this migration.

alter table public.cms_cases
  add column if not exists unreach_email_at timestamptz, add column if not exists unreach_email_by text, add column if not exists unreach_email_note text,
  add column if not exists unreach_sms_at   timestamptz, add column if not exists unreach_sms_by   text, add column if not exists unreach_sms_note   text,
  add column if not exists unreach_wa_at    timestamptz, add column if not exists unreach_wa_by    text, add column if not exists unreach_wa_note    text;

comment on column public.cms_cases.unreach_email_at is 'on the email side list since (null = in the email flow)';
comment on column public.cms_cases.unreach_sms_at   is 'on the SMS side list since (null = in the SMS flow)';
comment on column public.cms_cases.unreach_wa_at    is 'on the WhatsApp side list since (null = in the WhatsApp flow)';

create or replace function public.cms_set_unreach(p_phone text, p_flow text, p_on boolean, p_note text default null)
  returns void language plpgsql security definer set search_path to 'public' as $$
declare v_now timestamptz := now(); v_by text := auth.jwt() ->> 'email';
begin
  if not public.coll_can_read() then raise exception 'אין הרשאה'; end if;
  if auth.uid() is null then raise exception 'not logged in'; end if;
  if p_flow not in ('email', 'sms', 'wa') then raise exception 'bad flow'; end if;
  if not exists (select 1 from coll_cases where phone = p_phone) then raise exception 'case not found'; end if;
  insert into cms_cases (phone, updated_at) values (p_phone, v_now) on conflict (phone) do nothing;
  execute format('update cms_cases set unreach_%1$s_at = $1, unreach_%1$s_by = $2, unreach_%1$s_note = $3, updated_at = $4 where phone = $5', p_flow)
    using case when p_on then v_now end, case when p_on then v_by end, case when p_on then left(p_note, 300) end, v_now, p_phone;
  insert into cms_events (phone, flow, status, by_email, note, at)
    values (p_phone, p_flow, null, v_by, case when p_on then '🚫 לרשימת הצד: לא ניתן להשיג' else '↩ הוחזר מרשימת הצד לזרימה' end || coalesce(' · ' || left(p_note, 300), ''), v_now);
end;
$$;
