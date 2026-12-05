-- WHATSAPP (Cloud API) as a 4th flow, run like email (06.12.2026, owner's decision).
-- Stage 1 = the clicker's click in the dashboard, stages 2-4 automatic on the same day timer. Texts = Yair's SMS texts,
-- sent as Meta-approved templates. Its own status (wa_status), history (flow 'wa') and main switch ('wa', starts OFF).
-- SCHEMA ONLY: new columns are nullable with no default; no existing row is rewritten. One row added: the switch, OFF.
-- The old manual WhatsApp flow (coll_cases.status, wa.me links) is not touched.

-- 1. channel / flow 'wa'
alter table public.cms_messages drop constraint if exists cms_messages_channel_check;
alter table public.cms_messages add constraint cms_messages_channel_check check (channel in ('email', 'sms', 'wa'));
alter table public.cms_events drop constraint if exists cms_events_flow_check;
alter table public.cms_events add constraint cms_events_flow_check check (flow is null or flow in ('email', 'sms', 'wa'));
create index if not exists cms_messages_provider on public.cms_messages (provider_id) where provider_id is not null;

-- 2. WhatsApp's own status on the case
alter table public.cms_cases add column if not exists wa_status text
  check (wa_status is null or wa_status = any (array['חדש','נשלחה הודעה','בתהליך','בבדיקה/המתנה','בוצע – ממתין לאימות','נשלח מכתב התראה','תזכורת אחרונה נשלחה','סגור']));
alter table public.cms_cases add column if not exists wa_touched_at timestamptz;
alter table public.cms_cases add column if not exists wa_last_at timestamptz;

create or replace function public.cms_set_wa_status(p_phone text, p_status text, p_note text default null)
  returns void language plpgsql security definer set search_path to 'public' as $function$
declare v_now timestamptz := now();
begin
  if not public.coll_can_read() then raise exception 'אין הרשאה'; end if;
  if auth.uid() is null then raise exception 'not logged in'; end if;
  if p_status not in ('חדש','נשלחה הודעה','בתהליך','בבדיקה/המתנה','בוצע – ממתין לאימות','נשלח מכתב התראה','תזכורת אחרונה נשלחה','סגור') then
    raise exception 'invalid status';
  end if;
  if not exists (select 1 from coll_cases where phone = p_phone) then raise exception 'case not found'; end if;
  insert into cms_cases (phone, wa_status, wa_touched_at, wa_last_at, updated_at)
  values (p_phone, p_status, case when p_status <> 'חדש' then v_now end, v_now, v_now)
  on conflict (phone) do update
    set wa_status     = excluded.wa_status,
        wa_touched_at = coalesce(cms_cases.wa_touched_at, excluded.wa_touched_at),
        wa_last_at    = v_now,
        updated_at    = v_now;
  insert into cms_events (phone, status, note, by_email, flow)
  values (p_phone, p_status, left(p_note, 500), auth.jwt() ->> 'email', 'wa');
end;
$function$;
revoke all on function public.cms_set_wa_status(text, text, text) from public, anon;
grant execute on function public.cms_set_wa_status(text, text, text) to authenticated;

-- 3. main switch 'wa', starts OFF
alter table public.cms_switches drop constraint if exists cms_switches_channel_check;
alter table public.cms_switches add constraint cms_switches_channel_check check (channel in ('email', 'sms', 'email_r2', 'wa'));
insert into public.cms_switches (channel, is_on) values ('wa', false) on conflict do nothing;

create or replace function public.cms_set_switch(p_channel text, p_on boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'not logged in'; end if;
  if p_channel not in ('email', 'sms', 'email_r2', 'wa') then raise exception 'invalid channel'; end if;
  update cms_switches set is_on = p_on, by_email = auth.jwt() ->> 'email', updated_at = now() where channel = p_channel;
  insert into cms_runs (kind, sent, note)
  values ('switch', 0, (case p_channel when 'email' then '📧 מייל' when 'email_r2' then '📧 מייל · סבב 2' when 'wa' then '🟢 וואטסאפ' else '💬 SMS' end)
          || (case when p_on then ' הופעל' else ' כובה' end) || ' במתג הראשי · ' || coalesce(auth.jwt() ->> 'email', ''));
end; $$;
