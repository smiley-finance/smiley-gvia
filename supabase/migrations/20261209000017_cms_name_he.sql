-- Hebrew name for the messages (09.12.2026). Many customers typed their name in English; the messages greet them by name.
-- A clicker saves a Hebrew version and a switch picks which one the messages use. The original name in coll_cases is
-- NEVER changed (that table is Yair's engine's), so "back to the original" = the switch off; the Hebrew text is kept.
-- Additive: four nullable columns on cms_cases + one RPC. No customer rows are read or changed by this migration.
-- Read by: _shared/cms.ts merge() -> templates.js nm() / replies.js nm(); the dashboard (index.html nameRow()).

alter table public.cms_cases
  add column if not exists name_he     text,
  add column if not exists name_use_he boolean not null default false,
  add column if not exists name_by     text,
  add column if not exists name_at     timestamptz;

comment on column public.cms_cases.name_he     is 'the customer name in Hebrew, as a clicker wrote it (full name or first name; messages use the first word)';
comment on column public.cms_cases.name_use_he is 'true = the messages use name_he; false = the original coll_cases name';
comment on column public.cms_cases.name_by     is 'which clicker last changed the name or the switch (auth email)';
comment on column public.cms_cases.name_at     is 'when the name or the switch last changed';

-- p_name: the Hebrew name to save (null = keep the saved one, just flip the switch). p_use: which name the messages use.
create or replace function public.cms_set_name_he(p_phone text, p_name text, p_use boolean)
  returns void language plpgsql security definer set search_path to 'public' as $$
declare v_now timestamptz := now(); v_name text := nullif(btrim(p_name), '');
begin
  if not public.coll_can_read() then raise exception 'אין הרשאה'; end if;
  if auth.uid() is null then raise exception 'not logged in'; end if;
  if not exists (select 1 from coll_cases where phone = p_phone) then raise exception 'case not found'; end if;
  if v_name is not null and (length(v_name) > 60 or v_name !~ '[א-ת]') then raise exception 'השם חייב להיות בעברית (עד 60 תווים)'; end if;
  insert into cms_cases (phone, name_he, name_use_he, name_by, name_at, updated_at)
  values (p_phone, v_name, coalesce(p_use, false) and v_name is not null, auth.jwt() ->> 'email', v_now, v_now)
  on conflict (phone) do update
    set name_he     = coalesce(v_name, cms_cases.name_he),
        name_use_he = coalesce(p_use, false) and coalesce(v_name, cms_cases.name_he) is not null,
        name_by     = auth.jwt() ->> 'email',
        name_at     = v_now,
        updated_at  = v_now;
end;
$$;

revoke all on function public.cms_set_name_he(text, text, boolean) from public, anon;
grant execute on function public.cms_set_name_he(text, text, boolean) to authenticated;
