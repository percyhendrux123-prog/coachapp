-- A sign-in code read out by a coach is good for that coach's own record only.
-- client-signin-code lists every login it hands a code for, with the record it was for. When the
-- login comes off that record (record deleted, or login taken off), the login is deleted. Its
-- sessions, refresh tokens, unused codes, profile and challenge runs go with it (foreign keys).
-- So nothing carries over to another workspace's record. The person's next invite or code makes a
-- fresh login for the same email. Logins that are not on the list are not touched. (A
-- request refused at the very last check can leave a login on the list though no code was shown.)
-- Deploy the new client-signin-code before this file. It gives out no code until the list exists,
-- and lists the login before every code after that. The last statement here covers older, logged codes.
-- Test: supabase/tests/access_rules.test.sql.

create table public.coach_code_logins (
  user_id    uuid not null references auth.users(id) on delete cascade,
  client_id  uuid not null, -- no foreign key: the line must still be there while the record is being deleted
  created_at timestamptz not null default now(),
  primary key (user_id, client_id)
);
alter table public.coach_code_logins enable row level security;
revoke all on public.coach_code_logins from public, anon, authenticated;
grant select on public.coach_code_logins to service_role;

-- True when the login is on the record, has nothing in another workspace, and is now listed. The lock makes a delete of the record at the
-- same moment go first (then this says false) or wait (then the trigger below sees the line).
create or replace function public.list_coach_code_login(p_user_id uuid, p_client_id uuid)
returns boolean
language plpgsql
security definer
set search_path to 'public'
as $$
declare t uuid;
begin
  select tenant_id into t from public.clients where id = p_client_id and client_user_id = p_user_id for share;
  if not found then return false; end if;
  -- the same questions client-signin-code asks (askElsewhere)
  if exists (select 1 from public.clients c join auth.users u on lower(btrim(u.email)) = lower(btrim(c.email)) where u.id = p_user_id and c.tenant_id <> t)
     or exists (select 1 from public.profiles p where p.user_id = p_user_id and (p.role <> 'client' or p.tenant_id is distinct from t))
     or exists (select 1 from public.tenants w where w.coach_user_id = p_user_id)
     or exists (select 1 from public.challenge_runs r where r.participant_user_id = p_user_id and r.tenant_id <> t) then return false; end if;
  insert into public.coach_code_logins (user_id, client_id) values (p_user_id, p_client_id) on conflict do nothing;
  return true;
end;
$$;
revoke execute on function public.list_coach_code_login(uuid, uuid) from public, anon, authenticated;
grant execute on function public.list_coach_code_login(uuid, uuid) to service_role;

create or replace function public.end_coach_code_login()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if old.client_user_id is null then return null; end if;
  if tg_op = 'UPDATE' and new.client_user_id is not distinct from old.client_user_id then return null; end if;
  -- A coach's own login is never deleted from here, whatever the list says.
  delete from auth.users u
   where u.id = old.client_user_id
     and exists (select 1 from public.coach_code_logins l where l.user_id = u.id and l.client_id = old.id)
     and not exists (select 1 from public.tenants t where t.coach_user_id = u.id);
  return null;
end;
$$;
revoke execute on function public.end_coach_code_login() from public, anon, authenticated;

drop trigger if exists trg_end_coach_code_login on public.clients;
create trigger trg_end_coach_code_login after delete or update of client_user_id
  on public.clients for each row execute function public.end_coach_code_login();

-- Codes handed out before this file. The old log line names no login, so a login that already
-- existed when a code was given for the record it is on now counts as listed. A code whose log line
-- failed, or whose record is gone, leaves nothing to find here (see CHANGELOG.md).
insert into public.coach_code_logins (user_id, client_id)
select c.client_user_id, c.id
  from public.clients c join auth.users u on u.id = c.client_user_id
 where exists (select 1 from public.notification_log n
                where n.client_id = c.id and n.template = 'coach_signin_code' and u.created_at <= n.sent_at)
on conflict do nothing;

notify pgrst, 'reload schema';
