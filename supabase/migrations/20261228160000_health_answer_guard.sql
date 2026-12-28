-- The database keeps a record of every change to a health answer, and refuses a server-side caller
-- (an AI connection, an import, any edge function) that takes one away from a submitted health screen.
-- The connector has the same rule (supabase/functions/_shared/healthGuard.ts); this is one layer down,
-- for every caller. Test: supabase/tests/health_answer_guard.test.sql. It changes no existing row.
--
-- Who may still take an answer away: a signed-in person in the app (recorded), and the client filling in a
-- health form (a pending form turning submitted is a new screen, not an edit). The database can't tell who
-- filled that form in: the connector's own rule is what stops an AI there. SQL run by hand as the database
-- owner is recorded and not refused.

create table public.health_answer_changes (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references public.tenants(id) on delete cascade,
  client_id  uuid not null references public.clients(id) on delete cascade,
  intake_id  uuid not null, -- no foreign key: the record outlives the form
  action     text not null check (action in ('insert', 'update', 'delete')),
  actor_role text not null, -- authenticated, service_role, or the database login
  actor_user uuid,          -- the signed-in person, when there is one
  changed_at timestamptz not null default now(),
  before     jsonb,
  after      jsonb
);
create index health_answer_changes_client on public.health_answer_changes (client_id, changed_at desc);
alter table public.health_answer_changes enable row level security;
revoke all on public.health_answer_changes from public, anon, authenticated, service_role;
grant select on public.health_answer_changes to authenticated, service_role;
create policy hac_coach_read on public.health_answer_changes for select to authenticated
  using (tenant_id = public.current_tenant_id() and public.current_app_role() = 'coach');

-- The health part of a form. Same questions as PARQ_FIELDS in supabase/functions/mcp/intakeView.ts.
create function public.health_answers_of(p_answers jsonb, p_flags jsonb) returns jsonb
language sql immutable set search_path = public as $fn$
  select coalesce((select jsonb_object_agg(e.key, e.value)
                     from jsonb_each(case when jsonb_typeof(p_answers) = 'object' then p_answers else '{}'::jsonb end) e
                    where e.key in ('parq_heart_condition', 'parq_chest_pain', 'parq_dizziness', 'parq_bone_joint',
                                    'parq_bp_meds', 'parq_other_reason', 'pregnant', 'eating_disorder_history', 'medications')), '{}'::jsonb)
         || jsonb_build_object('health_flags', p_flags) $fn$;
revoke all on function public.health_answers_of(jsonb, jsonb) from public, anon, authenticated, service_role;

-- True when p_after no longer says something p_before says: a yes, a flag, or the words of a medication note.
create function public.health_answer_lost(p_before jsonb, p_after jsonb) returns boolean
language plpgsql immutable set search_path = public as $fn$
declare k text; v jsonb;
  f0 jsonb := p_before->'health_flags'; f1 jsonb := coalesce(p_after->'health_flags', 'null');
  m0 text := lower(btrim(regexp_replace(coalesce(p_before->>'medications', ''), '\s+', ' ', 'g')));
  m1 text := lower(btrim(regexp_replace(coalesce(p_after->>'medications', ''), '\s+', ' ', 'g')));
begin
  -- a plain "none" is not a medication: same words as MEDICATIONS_NONE_WORDS in supabase/functions/_shared/parq.ts
  if regexp_replace(m0, '[\s.,;:!?''"()]+', '', 'g') in ('none', 'no', 'n/a', 'na', 'nil', 'nothing', '-') then m0 := ''; end if;
  -- it may grow at its end only, after a space, comma or semicolon: "10" to "100" is a different answer
  if m0 <> '' and (jsonb_typeof(p_after->'medications') is distinct from 'string' or left(m1, length(m0)) <> m0
                   or substr(m1, length(m0) + 1) !~ '^($|[ ,;])') then return true; end if;
  for k, v in select * from jsonb_each(p_before - 'health_flags' - 'medications') loop
    if v not in ('false', 'null', '""', '0') and coalesce(p_after->k, 'null') in ('false', 'null', '""', '0') then return true; end if;
  end loop;
  -- The mark intake-submit puts on an AI's form until it has been checked (NOT_CHECKED in healthGuard.ts)
  -- is not a health answer, and is the only flag the server may take off.
  if jsonb_typeof(f0) = 'array' then f0 := f0 - 'health_screen_not_checked'; end if;
  -- Flags nobody can read are never tidied away by a machine.
  if jsonb_typeof(f0) <> 'array' or jsonb_typeof(f1) <> 'array' then return f0 is distinct from f1; end if;
  return not f1 @> f0;
end $fn$;
revoke all on function public.health_answer_lost(jsonb, jsonb) from public, anon, authenticated, service_role;

create function public.guard_health_answers() returns trigger
language plpgsql security definer set search_path = public as $fn$
declare
  r       public.intake_forms := case when tg_op = 'DELETE' then old else new end;
  v_role  text := coalesce(nullif(auth.role(), ''), session_user);
  v_was   jsonb; -- what this form said, once it was submitted
  v_file  jsonb; -- what this change is measured against
  v_now   jsonb;
begin
  if tg_op <> 'INSERT' and old.status = 'submitted' then v_was := health_answers_of(old.answers, old.health_flags); end if;
  if tg_op <> 'DELETE' and new.status = 'submitted' then v_now := health_answers_of(new.answers, new.health_flags); end if;
  if v_was is not distinct from v_now
     and (tg_op <> 'UPDATE' or (new.client_id, new.tenant_id, new.submitted_at, new.created_at) is not distinct from (old.client_id, old.tenant_id, old.submitted_at, old.created_at)) then return null; end if;

  v_file := v_was;
  -- A newly submitted form becomes the latest screen, so it is recorded against the one it replaces.
  if v_was is null then
    select health_answers_of(f.answers, f.health_flags) into v_file from public.intake_forms f
     where f.client_id = new.client_id and f.tenant_id = new.tenant_id and f.status = 'submitted' and f.id <> new.id
     order by f.submitted_at desc nulls last, f.created_at desc limit 1;
  end if;

  -- A pending form turning submitted is the client's own answer and may say no. One written straight in as
  -- submitted never passed through the client's hands, so it may not.
  if auth.uid() is null and v_role = 'service_role' and v_file is not null and (tg_op = 'INSERT' or v_was is not null)
     and (health_answer_lost(v_file, coalesce(v_now, '{}'::jsonb))
          -- The latest screen is the one that counts. Moving any screen, a clear one too, to another person or
          -- date can put a clear one on top of a yes.
          or (tg_op = 'UPDATE' and (new.client_id, new.tenant_id, new.submitted_at, new.created_at) is distinct from (old.client_id, old.tenant_id, old.submitted_at, old.created_at))) then
    raise exception 'A health answer can be added here, never taken away. The client answers again in the app, or the coach reviews it in the app.'
      using errcode = '42501', hint = 'health_answer_kept';
  end if;

  insert into public.health_answer_changes (tenant_id, client_id, intake_id, action, actor_role, actor_user, before, after)
  values (r.tenant_id, r.client_id, r.id, lower(tg_op), v_role, auth.uid(), v_file, v_now);
  return null;
end $fn$;
revoke all on function public.guard_health_answers() from public, anon, authenticated, service_role;
-- Emptying the table in one go would skip the trigger. Nothing in the app does it.
revoke truncate on public.intake_forms from anon, authenticated, service_role;
create trigger trg_guard_health_answers after insert or update or delete on public.intake_forms
  for each row execute function public.guard_health_answers();
