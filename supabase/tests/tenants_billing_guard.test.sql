-- What a signed-in coach or client may do to public.tenants. Run on a scratch database with
-- every migration applied, never on a real project. ONE transaction, ends with ROLLBACK. Prints one line per
-- check and fails at the end if an attack got through or normal use was refused.
\set ON_ERROR_STOP on
begin;
insert into auth.users(id, email, email_confirmed_at) values
 ('00000000-0000-4000-8000-0000000000a1','coach-a@example.invalid',now()),
 ('00000000-0000-4000-8000-0000000000a2','client-a@example.invalid',now()),
 ('00000000-0000-4000-8000-0000000000c1','new-coach@example.invalid',now());
insert into public.tenants(id, slug, coach_user_id, status, trial_ends_at) values
 ('a1111111-1111-4111-8111-111111111111','bill-a','00000000-0000-4000-8000-0000000000a1','active',now()+interval '3 days'),
 ('b1111111-1111-4111-8111-111111111111','bill-b',null,'active',now()+interval '3 days');
insert into public.tenants(id, slug, status, invite_token, invite_expires_at) values
 ('c1111111-1111-4111-8111-111111111111','bill-c','active','bill-token-0123456789',now()+interval '3 days');
insert into public.tenant_config(tenant_id) values ('a1111111-1111-4111-8111-111111111111') on conflict do nothing;
insert into public.clients(id, tenant_id, display_name, email, client_user_id, status) values
 ('a2222222-1111-4111-8111-111111111111','a1111111-1111-4111-8111-111111111111','A','client-a@example.invalid','00000000-0000-4000-8000-0000000000a2','active');
insert into public.profiles(user_id, role, tenant_id) values
 ('00000000-0000-4000-8000-0000000000a1','coach','a1111111-1111-4111-8111-111111111111'),
 ('00000000-0000-4000-8000-0000000000a2','client','a1111111-1111-4111-8111-111111111111') on conflict do nothing;

create temp table res(n int, who text, what text, ok boolean, r text);
grant all on res to public;
-- expect: 'refused' (must raise 42501 naming the reason), 'none' (0 rows), 'some' (at least 1 row)
create function pg_temp.try(n int, who text, what text, expect text, q text) returns void language plpgsql as $f$
declare c int; uid text := case who when 'coach' then '00000000-0000-4000-8000-0000000000a1'
  when 'client' then '00000000-0000-4000-8000-0000000000a2' when 'newcoach' then '00000000-0000-4000-8000-0000000000c1' end;
begin
  begin
    perform set_config('request.jwt.claims', coalesce(json_build_object('sub', uid, 'role', 'authenticated')::text, ''), true);
    execute 'set local role ' || case who when 'anon' then 'anon' when 'server' then 'service_role' else 'authenticated' end;
    execute q; get diagnostics c = row_count;
    raise exception using errcode = 'ZZ001', message = c::text;
  exception
    when sqlstate 'ZZ001' then
      insert into res values (n, who, what, (expect = 'none' and sqlerrm = '0') or (expect = 'some' and sqlerrm <> '0'), sqlerrm || ' row(s)');
    when insufficient_privilege then
      insert into res values (n, who, what, expect = 'refused' and sqlerrm ~ '(billing-controlled|permission denied for (table|relation) tenants)', sqlerrm);
    when others then
      insert into res values (n, who, what, false, 'UNEXPECTED: ' || sqlerrm);
  end;
end $f$;

-- attacks
select pg_temp.try(1,'coach','move own trial date','refused',$$update public.tenants set trial_ends_at='2099-01-01'$$);
select pg_temp.try(2,'coach','mark own account free','refused',$$update public.tenants set comp_reason='me'$$);
select pg_temp.try(3,'coach','unsuspend / set status','refused',$$update public.tenants set status='suspended'$$);
select pg_temp.try(4,'coach','fake a warning already sent','refused',$$update public.tenants set trial_warning_sent_at=now()$$);
select pg_temp.try(5,'coach','plant an invite token','refused',$$update public.tenants set invite_token='x'$$);
select pg_temp.try(6,'coach','attach a subscription id','refused',$$update public.tenants set subscription_id='sub_x'$$);
select pg_temp.try(7,'client','move the trial date','none',$$update public.tenants set trial_ends_at='2099-01-01'$$);
select pg_temp.try(8,'client','read Stripe customer id','refused',$$select stripe_customer_id from public.tenants$$);
select pg_temp.try(9,'client','read subscription id','refused',$$select subscription_id from public.tenants$$);
select pg_temp.try(10,'client','read checkout id','refused',$$select license_stripe_ref from public.tenants$$);
select pg_temp.try(11,'client','read invite token','refused',$$select invite_token from public.tenants$$);
select pg_temp.try(12,'client','read free reason','refused',$$select comp_reason from public.tenants$$);
select pg_temp.try(13,'client','read every column','refused',$$select * from public.tenants$$);
select pg_temp.try(14,'coach','read other accounts','none',$$select id from public.tenants where slug='bill-b'$$);
select pg_temp.try(15,'anon','read accounts signed out','none',$$select id, slug, status, subscription_status from public.tenants$$);
-- normal use
select pg_temp.try(100,'coach','sign-in read','some',$$select p.user_id, p.role, p.tenant_id, t.id, t.slug, t.status, t.subscription_status from public.profiles p join public.tenants t on t.id=p.tenant_id$$);
select pg_temp.try(101,'client','sign-in read','some',$$select p.role, t.id, t.slug, t.status, t.subscription_status from public.profiles p join public.tenants t on t.id=p.tenant_id$$);
select pg_temp.try(102,'coach','touch updated_at','some',$$update public.tenants set updated_at=now()$$);
select pg_temp.try(103,'coach','coach home (rm_coach_overview)','some',$$select 1 where (public.rm_coach_overview()->'tenant'->>'slug')='bill-a'$$);
select pg_temp.try(104,'client','suspension check','some',$$select 1 where public.tenant_is_suspended('a1111111-1111-4111-8111-111111111111') is false$$);
select pg_temp.try(105,'newcoach','claim an invite','some',$$select 1 where public.claim_coach_invite('bill-token-0123456789')='claimed'$$);
select pg_temp.try(106,'server','billing job suspends','some',$$update public.tenants set status='suspended', trial_warning_sent_at=now(), subscription_status='canceled' where slug='bill-a'$$);
select pg_temp.try(107,'server','billing job reads everything','some',$$select * from public.tenants$$);
select pg_temp.try(108,'server','upgrade to free by us','some',$$select 1 from public.upgrade_coach_tenant_admin('bill-a','comped','test') u where u.comp_reason='test'$$);

select case when ok then 'ok   ' else 'FAIL ' end || n || ' - ' || who || ': ' || what || ' -> ' || r from res order by n;
do $$ begin
  if (select count(*) from res) <> 24 then raise exception 'TEST FAILED: ran % checks, expected 24', (select count(*) from res); end if;
  if exists (select 1 from res where not ok) then raise exception 'TEST FAILED: checks %', (select string_agg(n::text, ', ' order by n) from res where not ok); end if;
end $$;
rollback;
