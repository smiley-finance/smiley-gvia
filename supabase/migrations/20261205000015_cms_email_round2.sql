-- EMAIL ROUND 2 (05.12.2026, owner's decision). A second round of 4 emails, email only, built ONLY from Yair's
-- existing templates (no new wording). Starts automatically 7 days after Round 1 stage 4, for customers who still
-- haven't paid. Its own status, history and main switch, shown separately on the 📧 page.
-- SCHEMA ONLY: new columns are nullable with no default, so no existing row is rewritten (null round = Round 1).
-- The one row added is the Round 2 main switch, OFF.

-- 1. which round a message / history line belongs to (null = Round 1)
alter table public.cms_messages add column if not exists round smallint check (round in (1, 2));
alter table public.cms_events   add column if not exists round smallint check (round in (1, 2));

-- one live copy per customer + ROUND + stage + channel (Round 2 stage 1 must not collide with Round 1 stage 1).
-- Built before the old one is dropped, so the double-send guard is never missing.
create unique index if not exists cms_messages_once_r on public.cms_messages (phone, coalesce(round, 1), stage, channel)
  where status not in ('failed', 'bounced');
drop index if exists public.cms_messages_once;

-- 2. Round 2's own status on the case (same status words as Round 1)
alter table public.cms_cases add column if not exists r2_status text
  check (r2_status is null or r2_status = any (array['חדש','נשלחה הודעה','בתהליך','בבדיקה/המתנה','בוצע – ממתין לאימות','נשלח מכתב התראה','תזכורת אחרונה נשלחה','סגור']));
alter table public.cms_cases add column if not exists r2_touched_at timestamptz;
alter table public.cms_cases add column if not exists r2_last_at timestamptz;

create or replace function public.cms_set_r2_status(p_phone text, p_status text, p_note text default null)
  returns void language plpgsql security definer set search_path to 'public' as $function$
declare v_now timestamptz := now();
begin
  if not public.coll_can_read() then raise exception 'אין הרשאה'; end if;
  if auth.uid() is null then raise exception 'not logged in'; end if;
  if p_status not in ('חדש','נשלחה הודעה','בתהליך','בבדיקה/המתנה','בוצע – ממתין לאימות','נשלח מכתב התראה','תזכורת אחרונה נשלחה','סגור') then
    raise exception 'invalid status';
  end if;
  if not exists (select 1 from coll_cases where phone = p_phone) then raise exception 'case not found'; end if;
  insert into cms_cases (phone, r2_status, r2_touched_at, r2_last_at, updated_at)
  values (p_phone, p_status, case when p_status <> 'חדש' then v_now end, v_now, v_now)
  on conflict (phone) do update
    set r2_status     = excluded.r2_status,
        r2_touched_at = coalesce(cms_cases.r2_touched_at, excluded.r2_touched_at),
        r2_last_at    = v_now,
        updated_at    = v_now;
  insert into cms_events (phone, status, note, by_email, flow, round)
  values (p_phone, p_status, left(p_note, 500), auth.jwt() ->> 'email', 'email', 2);
end;
$function$;
revoke all on function public.cms_set_r2_status(text, text, text) from public, anon;
grant execute on function public.cms_set_r2_status(text, text, text) to authenticated;

-- 3. Round 2 main switch, starts OFF (nothing from Round 2 goes out until someone turns it on)
alter table public.cms_switches drop constraint if exists cms_switches_channel_check;
alter table public.cms_switches add constraint cms_switches_channel_check check (channel in ('email', 'sms', 'email_r2'));
insert into public.cms_switches (channel, is_on) values ('email_r2', false) on conflict do nothing;

create or replace function public.cms_set_switch(p_channel text, p_on boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'not logged in'; end if;
  if p_channel not in ('email', 'sms', 'email_r2') then raise exception 'invalid channel'; end if;
  update cms_switches set is_on = p_on, by_email = auth.jwt() ->> 'email', updated_at = now() where channel = p_channel;
  insert into cms_runs (kind, sent, note)
  values ('switch', 0, (case p_channel when 'email' then '📧 מייל' when 'email_r2' then '📧 מייל · סבב 2' else '💬 SMS' end)
          || (case when p_on then ' הופעל' else ' כובה' end) || ' במתג הראשי · ' || coalesce(auth.jwt() ->> 'email', ''));
end; $$;
