-- Access-rule hardening, 2026-12-28. Each block closes one way around the row rules that was
-- reproduced on a local database first. The attacks are kept as a test:
-- supabase/tests/access_rules.test.sql fails on the schema before this file and passes after it.

-- 1. v_pending_program_drafts ran with its owner's rights, so row level security on
--    program_drafts and clients did not apply to it, and it was granted to anon: a signed-out
--    visitor holding the public key could read every pending draft's name, email and health
--    flags. It now runs as the caller, and only signed-in users and the server may read it.
alter view public.v_pending_program_drafts set (security_invoker = on);
revoke all on public.v_pending_program_drafts from public, anon, authenticated;
grant select on public.v_pending_program_drafts to authenticated;

-- 2. tenants: the guard listed the columns a coach may NOT change, so columns added later
--    (trial_ends_at, comp_reason, invite_*) were open and a coach could extend their own trial.
--    The app never writes this table from the browser, so nothing is allowed but updated_at.
--    A column added in future is refused until someone allows it here.
create or replace function public.tenants_guard_commercial_update()
returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  allowed constant text[] := array['updated_at'];
  blocked text[];
begin
  -- service_role and SECURITY DEFINER bodies (owner) pass straight through.
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  select array_agg(n.key order by n.key) into blocked
    from jsonb_each(to_jsonb(new)) n
    join jsonb_each(to_jsonb(old)) o on o.key = n.key
   where n.value is distinct from o.value and not (n.key = any (allowed));
  if blocked is not null then
    raise exception 'tenants: column(s) % are billing-controlled and cannot be changed from the app',
      array_to_string(blocked, ', ')
      using errcode = '42501';
  end if;
  return new;
end;
$$;

--    Members only need these columns. Stripe ids, the license session and the invite token
--    were readable by every client of the tenant. Same list for anon, which row security gives
--    no rows. A column added later is unreadable from the app until it is granted here.
revoke select on public.tenants from public, anon, authenticated;
grant select (id, coach_user_id, slug, plan, status, created_at, updated_at,
              subscription_status, trial_ends_at)
  on public.tenants to anon, authenticated;

-- 3. clients: same change, from a list of blocked columns to a list of allowed ones. A client
--    could rewrite their opt-out stamp, their check-in schedule, where they came from and the
--    checkout they are matched to, or swap the phone number under a "verified" stamp.
create or replace function public.clients_guard_self_update()
returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  allowed constant text[] := array[
    'display_name', 'updated_at', 'welcome_seen',
    'notif_enabled', 'notif_channels', 'push_subscription',
    'age', 'sex', 'height_cm', 'height_in', 'weight_kg', 'weight_lb',
    'goal_weight_kg', 'goal_weight_lb', 'body_fat_pct', 'activity_level', 'unit_pref'];
  blocked text[];
begin
  -- service_role, and SECURITY DEFINER bodies owned by postgres (the claim path, intake).
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  -- The coach owns every client record in their tenant; clients_coach_all scopes the rows.
  if public.current_app_role() = 'coach' then
    return new;
  end if;

  select array_agg(n.key order by n.key) into blocked
    from jsonb_each(to_jsonb(new)) n
    join jsonb_each(to_jsonb(old)) o on o.key = n.key
   where n.value is distinct from o.value and not (n.key = any (allowed));
  if blocked is not null then
    -- 42501 = insufficient_privilege; PostgREST surfaces this as HTTP 403.
    raise exception 'clients: column(s) % are coach-controlled and cannot be changed by a client',
      array_to_string(blocked, ', ')
      using errcode = '42501';
  end if;

  -- Turning texts ON needs the recorded consent path. A stale app tab may still send
  -- sms: true while saving a push setting, so keep the stored value instead of failing.
  if coalesce(new.notif_channels->>'sms', 'false') = 'true'
     and coalesce(old.notif_channels->>'sms', 'false') <> 'true' then
    new.notif_channels := jsonb_set(new.notif_channels, '{sms}', 'false'::jsonb);
  end if;
  return new;
end;
$$;

-- 4. A row's client must belong to the row's tenant. The coach policies check only tenant_id,
--    so a coach could write a message, program or meal plan that showed up for another
--    coach's client, or read another coach's program by assigning it to their own client.
create or replace function public.enforce_client_in_tenant()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if new.client_id is not null and not exists (
    select 1 from public.clients c where c.id = new.client_id and c.tenant_id = new.tenant_id
  ) then
    raise exception '%: client is not in this tenant', tg_table_name using errcode = '42501';
  end if;
  return new;
end;
$$;

create or replace function public.enforce_program_in_tenant()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if new.program_id is not null and not exists (
    select 1 from public.programs p where p.id = new.program_id and p.tenant_id = new.tenant_id
  ) then
    raise exception '%: program is not in this tenant', tg_table_name using errcode = '42501';
  end if;
  return new;
end;
$$;

do $attach$
declare r record;
begin
  -- message_reads is the reader's own bookmark and never shown to anyone else.
  for r in
    select c.oid::regclass as rel
      from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
       and c.relname not in ('clients', 'message_reads')
       and (select count(*) from pg_attribute a
             where a.attrelid = c.oid and a.attname in ('tenant_id', 'client_id')
               and not a.attisdropped) = 2
  loop
    execute format('drop trigger if exists trg_client_in_tenant on %s', r.rel);
    execute format('create trigger trg_client_in_tenant before insert or update of tenant_id, client_id
                    on %s for each row execute function public.enforce_client_in_tenant()', r.rel);
  end loop;
end
$attach$;

drop trigger if exists trg_program_in_tenant on public.assignments;
create trigger trg_program_in_tenant before insert or update of tenant_id, program_id
  on public.assignments for each row execute function public.enforce_program_in_tenant();

-- 5. File paths. The server signs these paths with full rights, so a row naming someone
--    else's file handed out a working link to it. A path must sit in its own folder.
create or replace function public.path_in_folder(p_path text, p_folder text)
returns boolean
language sql
immutable
set search_path to 'public'
as $$
  select p_path is not null
     and left(p_path, length(p_folder) + 1) = p_folder || '/'
     and p_path !~ '(^|/)\.\.?(/|$)' and p_path !~ '[\\%]';
$$;

create or replace function public.enforce_file_path()
returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  bad boolean := false;
begin
  if tg_table_name = 'progress_photos' then
    bad := not public.path_in_folder(new.photo_url, new.tenant_id || '/' || new.client_id);
  elsif tg_table_name = 'client_documents' then
    bad := not public.path_in_folder(new.storage_path, new.tenant_id || '/' || new.client_id);
  elsif tg_table_name = 'brief_slides' then
    bad := not public.path_in_folder(new.image_path, new.tenant_id::text);
  elsif tg_table_name = 'checkins' then
    if new.photo_urls is null or jsonb_typeof(new.photo_urls) = 'null' then return new; end if;
    if jsonb_typeof(new.photo_urls) <> 'array' then bad := true;
    else
      select coalesce(bool_or(not coalesce(public.path_in_folder(
               case when jsonb_typeof(e) = 'object' then e->>'url' else e #>> '{}' end,
               new.tenant_id || '/' || new.client_id), false)), false)
        into bad from jsonb_array_elements(new.photo_urls) e;
    end if;
  end if;
  if coalesce(bad, true) then
    raise exception '%: file path is outside this record''s own folder', tg_table_name using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_file_path on public.progress_photos;
create trigger trg_file_path before insert or update of tenant_id, client_id, photo_url
  on public.progress_photos for each row execute function public.enforce_file_path();
drop trigger if exists trg_file_path on public.client_documents;
create trigger trg_file_path before insert or update of tenant_id, client_id, storage_path
  on public.client_documents for each row execute function public.enforce_file_path();
drop trigger if exists trg_file_path on public.brief_slides;
create trigger trg_file_path before insert or update of tenant_id, image_path
  on public.brief_slides for each row execute function public.enforce_file_path();
drop trigger if exists trg_file_path on public.checkins;
create trigger trg_file_path before insert or update of tenant_id, client_id, photo_urls
  on public.checkins for each row execute function public.enforce_file_path();

-- The trigger runs as the person saving the row, so they must be able to call the check.
grant execute on function public.path_in_folder(text, text) to anon, authenticated, service_role;

-- 6. A client could record someone else (their coach) as the maker of a connector token.
drop policy if exists ct_client_insert on public.connector_tokens;
create policy ct_client_insert on public.connector_tokens for insert
  with check (
    kind = 'client' and created_by = auth.uid()
    and client_id = public.current_client_id() and tenant_id = public.current_tenant_id()
    and (scope = 'read'
      or (scope = 'comms' and not exists (select 1 from public.tenant_config c
            where c.tenant_id = public.current_tenant_id() and c.mode = 'self_serve'))
      or (scope = 'owner' and exists (select 1 from public.tenant_config c
            where c.tenant_id = public.current_tenant_id() and c.mode = 'self_serve'))));

-- 7. Coaches read challenge runs; the server writes them. A coach who could insert a run for
--    any login id could read that person's email back through challenge_runs_for_coach().
drop policy if exists cruns_coach_all on public.challenge_runs;
drop policy if exists cruns_coach_read on public.challenge_runs;
create policy cruns_coach_read on public.challenge_runs for select
  using (tenant_id = public.current_tenant_id() and public.current_app_role() = 'coach');

-- 8. Left over from a retired public form: anon could insert intake rows into one fixed
--    tenant id. The intake form goes through the intake-submit function.
drop policy if exists intake_submissions_ingress_insert on public.intake_submissions;
drop policy if exists client_allergies_ingress_insert on public.client_allergies;
drop policy if exists client_dietary_ingress_insert on public.client_dietary_restrictions;

-- 9. Phone check: the caller supplied the hash of the code they would then "confirm", so any
--    number could be marked verified and opted in to texts. Nothing in the app calls these.
--    Before texting is switched on, a server function must make the code and send it.
revoke execute on function public.request_phone_otp(text, text) from public, anon, authenticated;
revoke execute on function public.verify_phone_otp(text, text) from public, anon, authenticated;
revoke execute on function public.record_consent(public.consent_event_type, public.notif_channel, text, text, jsonb, jsonb, text, text)
  from public, anon, authenticated;

revoke execute on function public.enforce_client_in_tenant() from public, anon, authenticated;
revoke execute on function public.enforce_program_in_tenant() from public, anon, authenticated;
revoke execute on function public.enforce_file_path() from public, anon, authenticated;

-- 10. A coach could put any login id on one of their client records, so that person's sign-in opened
--     the coach's workspace. Joining a login to a record is done by the claim and invite functions
--     (SECURITY DEFINER) and the server, never by a plain write. Taking a login off stays possible.
create or replace function public.refuse_login_link_from_app()
returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if current_user in ('authenticated', 'anon') and new.client_user_id is not null
     and (tg_op = 'INSERT' or new.client_user_id is distinct from old.client_user_id) then
    raise exception 'clients: a login is joined to a record by its invite, not from the app' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke execute on function public.refuse_login_link_from_app() from public, anon, authenticated;
drop trigger if exists trg_refuse_login_link_from_app on public.clients;
create trigger trg_refuse_login_link_from_app before insert or update of client_user_id
  on public.clients for each row execute function public.refuse_login_link_from_app();
