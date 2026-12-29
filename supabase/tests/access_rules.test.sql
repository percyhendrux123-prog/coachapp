-- Who can reach what: attacks that must be refused, and normal use that must still work.
-- Run on a local or throwaway database with every migration applied, never one with real
-- clients. Everything is rolled back. Prints one line per check; fails at the end if any
-- attack got through or any normal action was refused.
-- More on billing columns: tenants_billing_guard.test.sql.
\set ON_ERROR_STOP on
begin;
insert into auth.users(id,email,email_confirmed_at) values
 ('00000000-0000-4000-8000-0000000000a1','coacha@example.invalid',now()),('00000000-0000-4000-8000-0000000000b1','coachb@example.invalid',now()),
 ('00000000-0000-4000-8000-0000000000a2','cla@example.invalid',now()),('00000000-0000-4000-8000-0000000000b2','clb@example.invalid',now()),('00000000-0000-4000-8000-0000000000a3','cla2@example.invalid',now());
insert into tenants(id,slug,coach_user_id,trial_ends_at) values ('a1111111-1111-4111-8111-111111111111','ta','00000000-0000-4000-8000-0000000000a1',now()+interval '3 days'),('b1111111-1111-4111-8111-111111111111','tb','00000000-0000-4000-8000-0000000000b1',null);
-- the fixed workspace id the retired public form wrote to (check 22)
insert into tenants(id,slug) values ('a0000000-0000-4000-a000-000000000001','fixed-form') on conflict do nothing;
insert into tenant_config(tenant_id) values ('a1111111-1111-4111-8111-111111111111'),('b1111111-1111-4111-8111-111111111111');
insert into clients(id,tenant_id,display_name,email,client_user_id,status) values
 ('a2222222-1111-4111-8111-111111111111','a1111111-1111-4111-8111-111111111111','A','cla@example.invalid','00000000-0000-4000-8000-0000000000a2','active'),
 ('a3333333-1111-4111-8111-111111111111','a1111111-1111-4111-8111-111111111111','A2','cla2@example.invalid','00000000-0000-4000-8000-0000000000a3','active'),
 ('b2222222-1111-4111-8111-111111111111','b1111111-1111-4111-8111-111111111111','B','clb@example.invalid','00000000-0000-4000-8000-0000000000b2','active');
insert into profiles(user_id,role,tenant_id) values ('00000000-0000-4000-8000-0000000000a1','coach','a1111111-1111-4111-8111-111111111111'),('00000000-0000-4000-8000-0000000000b1','coach','b1111111-1111-4111-8111-111111111111'),('00000000-0000-4000-8000-0000000000a2','client','a1111111-1111-4111-8111-111111111111'),('00000000-0000-4000-8000-0000000000a3','client','a1111111-1111-4111-8111-111111111111'),('00000000-0000-4000-8000-0000000000b2','client','b1111111-1111-4111-8111-111111111111') on conflict do nothing;
insert into programs(id,tenant_id,name,structure) values ('b4444444-1111-4111-8111-111111111111','b1111111-1111-4111-8111-111111111111','secret B','{}'),('a4444444-1111-4111-8111-111111111111','a1111111-1111-4111-8111-111111111111','A prog','{}');
insert into program_drafts(tenant_id,client_id,status,health_flags) values ('b1111111-1111-4111-8111-111111111111','b2222222-1111-4111-8111-111111111111','held_medical','["heart"]');
create temp table res(n int, who text, what text, r text); grant all on res to public;
create function pg_temp.try(n int, who text, uid text, what text, q text) returns void language plpgsql as $f$
declare c int; role text := case when who='anon' then 'anon' else 'authenticated' end;
begin
  begin
    perform set_config('request.jwt.claims', case when uid is null then '{"role":"anon"}' else json_build_object('sub',uid,'role','authenticated')::text end, true);
    execute 'set local role '||role;
    execute q; get diagnostics c = row_count;
    execute 'reset role';
    raise exception using errcode='ZZ001', message=c::text;
  exception when sqlstate 'ZZ001' then execute 'reset role'; insert into res values(n,who,what,case when sqlerrm='0' then 'closed (0 rows)' else 'went through, '||sqlerrm||' row' end);
  when others then execute 'reset role'; insert into res values(n,who,what,'closed: '||left(sqlerrm,90)); end;
end $f$;
\set A '''00000000-0000-4000-8000-0000000000a1'''
\set C '''00000000-0000-4000-8000-0000000000a2'''
insert into messages(tenant_id,client_id,sender_role,body) values ('a1111111-1111-4111-8111-111111111111','a2222222-1111-4111-8111-111111111111','coach','first');
insert into challenges(id,tenant_id,title,slug) values ('c1111111-1111-4111-8111-111111111111','a1111111-1111-4111-8111-111111111111','C','c');
insert into program_drafts(tenant_id,client_id,status,health_flags) values ('a1111111-1111-4111-8111-111111111111','a2222222-1111-4111-8111-111111111111','draft','[]');
insert into storage.objects(bucket_id,name) values ('progress-photos','b1111111-1111-4111-8111-111111111111/b2222222-1111-4111-8111-111111111111/x.jpg'),('client-documents','b1111111-1111-4111-8111-111111111111/b2222222-1111-4111-8111-111111111111/id.pdf'),('progress-photos','a1111111-1111-4111-8111-111111111111/a3333333-1111-4111-8111-111111111111/x.jpg');
-- attacks (n below 100): every one must be refused or touch no rows
select pg_temp.try(1,'anon',null,'read pending drafts view','select * from v_pending_program_drafts');
select pg_temp.try(2,'coachA',:A,'read other tenant drafts by view','select * from v_pending_program_drafts where tenant_id=''b1111111-1111-4111-8111-111111111111''');
select pg_temp.try(3,'clientA',:C,'read drafts view','select * from v_pending_program_drafts');
select pg_temp.try(4,'coachA',:A,'extend own trial','update tenants set trial_ends_at=''2099-01-01''');
select pg_temp.try(5,'coachA',:A,'comp own account','update tenants set comp_reason=''me''');
select pg_temp.try(6,'coachA',:A,'message client of B','insert into messages(tenant_id,client_id,sender_role,body) values (''a1111111-1111-4111-8111-111111111111'',''b2222222-1111-4111-8111-111111111111'',''coach'',''hi'')');
select pg_temp.try(7,'coachA',:A,'assign program to client of B','insert into assignments(tenant_id,client_id,program_id) values (''a1111111-1111-4111-8111-111111111111'',''b2222222-1111-4111-8111-111111111111'',''a4444444-1111-4111-8111-111111111111'')');
select pg_temp.try(8,'coachA',:A,'assign B program to own client','insert into assignments(tenant_id,client_id,program_id) values (''a1111111-1111-4111-8111-111111111111'',''a2222222-1111-4111-8111-111111111111'',''b4444444-1111-4111-8111-111111111111'')');
select pg_temp.try(9,'coachA',:A,'meal plan for client of B','insert into client_meal_plans(tenant_id,client_id,status) values (''a1111111-1111-4111-8111-111111111111'',''b2222222-1111-4111-8111-111111111111'',''draft'')');
select pg_temp.try(10,'clientA',:C,'photo row naming another client file','insert into progress_photos(tenant_id,client_id,photo_url) values (''a1111111-1111-4111-8111-111111111111'',''a2222222-1111-4111-8111-111111111111'',''b1111111-1111-4111-8111-111111111111/b2222222-1111-4111-8111-111111111111/x.jpg'')');
select pg_temp.try(11,'clientA',:C,'same through submit_checkin','select submit_checkin(null,''[{"url":"b1111111-1111-4111-8111-111111111111/b2222222-1111-4111-8111-111111111111/x.jpg"}]'',''{}'')');
select pg_temp.try(12,'coachA',:A,'document row naming B file','insert into client_documents(tenant_id,client_id,kind,storage_path,mime_type,filename,size_bytes) values (''a1111111-1111-4111-8111-111111111111'',''a2222222-1111-4111-8111-111111111111'',''other'',''b1111111-1111-4111-8111-111111111111/x/id.pdf'',''application/pdf'',''id.pdf'',5)');
select pg_temp.try(13,'coachA',:A,'brief slide naming B image','insert into brief_slides(tenant_id,image_path,position) values (''a1111111-1111-4111-8111-111111111111'',''b1111111-1111-4111-8111-111111111111/logo.png'',1)');
select pg_temp.try(14,'clientA',:C,'clear own opt-out record','update clients set sms_opted_out_at=now(), stripe_checkout_session_id=''cs_x''');
select pg_temp.try(15,'clientA',:C,'change phone keeping verified stamp','update clients set phone_e164=''+15550100''');
select pg_temp.try(16,'clientA',:C,'owner token on coached tenant','insert into connector_tokens(tenant_id,created_by,kind,client_id,scope,label,token_hash) values (''a1111111-1111-4111-8111-111111111111'',''00000000-0000-4000-8000-0000000000a2'',''client'',''a2222222-1111-4111-8111-111111111111'',''owner'',''x'',''h1'')');
select pg_temp.try(17,'clientA',:C,'token stamped as made by the coach','insert into connector_tokens(tenant_id,created_by,kind,client_id,scope,label,token_hash) values (''a1111111-1111-4111-8111-111111111111'',''00000000-0000-4000-8000-0000000000a1'',''client'',''a2222222-1111-4111-8111-111111111111'',''read'',''x'',''h2'')');
select pg_temp.try(18,'clientA',:C,'read other client same tenant','select * from clients where id<>''a2222222-1111-4111-8111-111111111111''');
select pg_temp.try(19,'coachA',:A,'read B clients','select * from clients where tenant_id=''b1111111-1111-4111-8111-111111111111''');
select pg_temp.try(20,'clientA',:C,'become coach','update profiles set role=''coach''');
select pg_temp.try(21,'clientA',:C,'read coach billing ids','select stripe_customer_id, license_stripe_ref, invite_token from tenants');
select pg_temp.try(22,'anon',null,'junk intake into fixed tenant','insert into intake_submissions(tenant_id,status) values (''a0000000-0000-4000-a000-000000000001'',''new'')');
select pg_temp.try(23,'coachA',:A,'coach moves own client to B','update clients set tenant_id=''b1111111-1111-4111-8111-111111111111'' where id=''a2222222-1111-4111-8111-111111111111''');
insert into auth.users(id,email,email_confirmed_at) values ('00000000-0000-4000-8000-0000000000c9','new@example.invalid',now());
select pg_temp.try(24,'coachA',:A,'coach links stranger login to client row','update clients set client_user_id=''00000000-0000-4000-8000-0000000000c9'' where id=''a2222222-1111-4111-8111-111111111111''');
select pg_temp.try(25,'clientA',:C,'change token scope','update connector_tokens set scope=''owner''');
select pg_temp.try(26,'clientA',:C,'phone otp with own hash (self-verified)','select verify_phone_otp(''h'',''v'') from (select request_phone_otp(''+15550199'',''h'')) x');
select pg_temp.try(45,'clientA',:C,'confirm a phone code','select verify_phone_otp(''h'',''v'')');
select pg_temp.try(46,'clientA',:C,'write own consent record','select record_consent(null::consent_event_type,null::notif_channel,null,null,null,null,null,null)');
select pg_temp.try(47,'coachA',:A,'coach adds a record holding a stranger login','insert into clients(tenant_id,display_name,client_user_id) values (''a1111111-1111-4111-8111-111111111111'',''x'',''00000000-0000-4000-8000-0000000000c9'')');
select pg_temp.try(48,'clientA',:C,'ask for a phone code','select request_phone_otp(''+15550000199'',''h'')');
select pg_temp.try(27,'coachA',:A,'insert a run for any login id','insert into challenge_runs(tenant_id,challenge_id,participant_user_id) values (''a1111111-1111-4111-8111-111111111111'',''c1111111-1111-4111-8111-111111111111'',''00000000-0000-4000-8000-0000000000b2'')');
select pg_temp.try(28,'coachA',:A,'release a client of B','select release_client(''b2222222-1111-4111-8111-111111111111'',false)');
select pg_temp.try(29,'coachA',:A,'build a meal plan for a client of B','select assemble_client_meal_plan(''b2222222-1111-4111-8111-111111111111'',3,1)');
select pg_temp.try(30,'coachA',:A,'message a client of B by function','select send_coach_message(''b2222222-1111-4111-8111-111111111111'',''hi'')');
select pg_temp.try(31,'coachA',:A,'schedule check-ins for a client of B','select schedule_client_checkins(''b2222222-1111-4111-8111-111111111111'',1,null)');
select pg_temp.try(32,'coachA',:A,'set body metrics on a client of B','select confirm_client_body_metrics(''b2222222-1111-4111-8111-111111111111'',30,''male'',70,180,170)');
select pg_temp.try(33,'coachA',:A,'read the release list of a client of B','select release_checklist(''b2222222-1111-4111-8111-111111111111'')');
select pg_temp.try(34,'clientA',:C,'release myself','select release_client(''a2222222-1111-4111-8111-111111111111'',false)');
select pg_temp.try(35,'clientA',:C,'read another client photo file','select * from storage.objects where name like ''%/a3333333%''');
select pg_temp.try(36,'coachA',:A,'read B photo and document files','select * from storage.objects where name like ''b1111111%''');
select pg_temp.try(37,'anon',null,'read any stored file','select * from storage.objects');
select pg_temp.try(38,'clientA',:C,'upload into another client folder','insert into storage.objects(bucket_id,name) values (''progress-photos'',''a1111111-1111-4111-8111-111111111111/a3333333-1111-4111-8111-111111111111/y.jpg'')');
select pg_temp.try(39,'coachA',:A,'convert a buyer without being the owner','select convert_system_buyer_to_coaching(''b2222222-1111-4111-8111-111111111111'')');
select pg_temp.try(40,'clientA',:C,'write as the coach','insert into messages(tenant_id,client_id,sender_role,body) values (''a1111111-1111-4111-8111-111111111111'',''a2222222-1111-4111-8111-111111111111'',''coach'',''hi'')');
select pg_temp.try(41,'clientA',:C,'read oauth codes','select * from oauth_codes');
select pg_temp.try(42,'coachA',:A,'read billing grace rows','select * from tenant_payment_grace');
select pg_temp.try(43,'clientA',:C,'check-in photo path that climbs out','insert into checkins(tenant_id,client_id,photo_urls) values (''a1111111-1111-4111-8111-111111111111'',''a2222222-1111-4111-8111-111111111111'',''["a1111111-1111-4111-8111-111111111111/a2222222-1111-4111-8111-111111111111/../a3333333-1111-4111-8111-111111111111/x.jpg"]'')');
select pg_temp.try(44,'clientA',:C,'photo row holding an outside link','insert into progress_photos(tenant_id,client_id,photo_url) values (''a1111111-1111-4111-8111-111111111111'',''a2222222-1111-4111-8111-111111111111'',''https://example.invalid/x.jpg'')');
-- normal use (n from 100): every one must go through
select pg_temp.try(100,'clientA',:C,'save push settings','update clients set notif_enabled=true, notif_channels=''{"push":true,"sms":true}'', welcome_seen=true, updated_at=now()');
select pg_temp.try(101,'clientA',:C,'check in with own photo','insert into checkins(tenant_id,client_id,photo_urls) values (''a1111111-1111-4111-8111-111111111111'',''a2222222-1111-4111-8111-111111111111'',''["a1111111-1111-4111-8111-111111111111/a2222222-1111-4111-8111-111111111111/checkins/1.jpg"]'')');
select pg_temp.try(102,'clientA',:C,'check in with no photo','insert into checkins(tenant_id,client_id) values (''a1111111-1111-4111-8111-111111111111'',''a2222222-1111-4111-8111-111111111111'')');
select pg_temp.try(103,'clientA',:C,'add own photo','insert into progress_photos(tenant_id,client_id,photo_url) values (''a1111111-1111-4111-8111-111111111111'',''a2222222-1111-4111-8111-111111111111'',''a1111111-1111-4111-8111-111111111111/a2222222-1111-4111-8111-111111111111/checkins/1.jpg'')');
select pg_temp.try(104,'clientA',:C,'submit_checkin with own photo','select submit_checkin(180,''[{"url":"a1111111-1111-4111-8111-111111111111/a2222222-1111-4111-8111-111111111111/a.jpg"}]'',''{}'')');
select pg_temp.try(105,'clientA',:C,'message the coach','insert into messages(tenant_id,client_id,sender_role,body) values (''a1111111-1111-4111-8111-111111111111'',''a2222222-1111-4111-8111-111111111111'',''client'',''hi'')');
select pg_temp.try(106,'clientA',:C,'make a read token','insert into connector_tokens(tenant_id,created_by,kind,client_id,scope,label,token_hash) values (''a1111111-1111-4111-8111-111111111111'',''00000000-0000-4000-8000-0000000000a2'',''client'',''a2222222-1111-4111-8111-111111111111'',''read'',''x'',''h3'')');
select pg_temp.try(107,'clientA',:C,'see own app status','select id, slug, status, subscription_status from tenants');
select pg_temp.try(108,'coachA',:A,'message own client','insert into messages(tenant_id,client_id,sender_role,body) values (''a1111111-1111-4111-8111-111111111111'',''a2222222-1111-4111-8111-111111111111'',''coach'',''hi'')');
select pg_temp.try(109,'coachA',:A,'assign own program','insert into assignments(tenant_id,client_id,program_id) values (''a1111111-1111-4111-8111-111111111111'',''a2222222-1111-4111-8111-111111111111'',''a4444444-1111-4111-8111-111111111111'')');
select pg_temp.try(110,'coachA',:A,'file own client document','insert into client_documents(tenant_id,client_id,kind,storage_path,mime_type,filename,size_bytes) values (''a1111111-1111-4111-8111-111111111111'',''a2222222-1111-4111-8111-111111111111'',''other'',''a1111111-1111-4111-8111-111111111111/a2222222-1111-4111-8111-111111111111/id.pdf'',''application/pdf'',''id.pdf'',5)');
select pg_temp.try(111,'coachA',:A,'add own brief slide','insert into brief_slides(tenant_id,image_path) values (''a1111111-1111-4111-8111-111111111111'',''a1111111-1111-4111-8111-111111111111/brief-slides/1.png'')');
select pg_temp.try(112,'coachA',:A,'change own client schedule','update clients set checkin_cadence=''weekly'' where id=''a2222222-1111-4111-8111-111111111111''');
select pg_temp.try(113,'coachA',:A,'see own pending drafts','select * from v_pending_program_drafts');
select pg_temp.try(114,'coachA',:A,'read own roster messages','select * from messages');
select pg_temp.try(116,'coachA',:A,'add own client','insert into clients(tenant_id,display_name,email) values (''a1111111-1111-4111-8111-111111111111'',''new'',''n@example.invalid'')');
select pg_temp.try(117,'coachA',:A,'take a login off own client','update clients set client_user_id=null where id=''a2222222-1111-4111-8111-111111111111''');

-- A sign-in code read out by coach B (client-signin-code). The rows below are what that function
-- leaves behind; from then on "her" login is in someone else's hands.
-- V1: already coach A's invited client. V2: coach B goes first, coach A adds her later.
insert into auth.users(id,email) values ('00000000-0000-4000-8000-0000000000d1','v1@example.invalid'),('00000000-0000-4000-8000-0000000000d2','v2@example.invalid'),('00000000-0000-4000-8000-0000000000d3','plain@example.invalid');
insert into clients(id,tenant_id,display_name,email,status,invite_token) values ('a5555551-1111-4111-8111-111111111111','a1111111-1111-4111-8111-111111111111','V1','v1@example.invalid','invited','invite-token-of-coach-a-v1');
insert into clients(id,tenant_id,display_name,email,client_user_id,status) values
 ('b5555551-1111-4111-8111-111111111111','b1111111-1111-4111-8111-111111111111','V1','v1@example.invalid','00000000-0000-4000-8000-0000000000d1','active'),
 ('b5555552-1111-4111-8111-111111111111','b1111111-1111-4111-8111-111111111111','V2','v2@example.invalid','00000000-0000-4000-8000-0000000000d2','active'),
 ('b5555553-1111-4111-8111-111111111111','b1111111-1111-4111-8111-111111111111','P','plain@example.invalid','00000000-0000-4000-8000-0000000000d3','active'),
 ('b5555554-1111-4111-8111-111111111111','b1111111-1111-4111-8111-111111111111','Coach A','coacha@example.invalid','00000000-0000-4000-8000-0000000000a1','active');
insert into profiles(user_id,role,tenant_id) select ('00000000-0000-4000-8000-0000000000d'||n)::uuid,'client','b1111111-1111-4111-8111-111111111111' from generate_series(1,3) n;
-- on a database without the list, the attacks below go through and the test says so
do $$ begin if to_regclass('public.coach_code_logins') is not null then
  insert into coach_code_logins(user_id,client_id) values ('00000000-0000-4000-8000-0000000000d1','b5555551-1111-4111-8111-111111111111'),('00000000-0000-4000-8000-0000000000d2','b5555552-1111-4111-8111-111111111111'),
   ('00000000-0000-4000-8000-0000000000a1','b5555554-1111-4111-8111-111111111111'),
   ('00000000-0000-4000-8000-0000000000d3','a5555551-1111-4111-8111-111111111111'); -- noted for a record she never got on
end if; end $$;
update auth.users set email_confirmed_at=now() where email in ('v1@example.invalid','v2@example.invalid','plain@example.invalid');
insert into clients(id,tenant_id,display_name,email,status) values ('a5555552-1111-4111-8111-111111111111','a1111111-1111-4111-8111-111111111111','V2','v2@example.invalid','invited');
insert into intake_forms(tenant_id,client_id,token,status,answers) select tenant_id,id,'t-'||id,'submitted','{"parq":"PRIVATE"}' from clients where id::text like 'a555555%';
\set B '''00000000-0000-4000-8000-0000000000b1'''
\set D2 '''00000000-0000-4000-8000-0000000000d2'''
\set as1 'select set_config(''request.jwt.claims'',''{"sub":"00000000-0000-4000-8000-0000000000d1","role":"authenticated"}'',true);'
\set as2 'select set_config(''request.jwt.claims'',''{"sub":"00000000-0000-4000-8000-0000000000d2","role":"authenticated"}'',true);'
\set del1 'delete from clients where id=''b5555551-1111-4111-8111-111111111111'';'
\set del2 'delete from clients where id=''b5555552-1111-4111-8111-111111111111'';'
\set off1 'update clients set client_user_id=null, email=null where id=''b5555551-1111-4111-8111-111111111111'';'
\set recs 'select * from clients where id::text like ''a555555%'';'
\set forms 'select * from intake_forms where client_id::text like ''a555555%'';'
select pg_temp.try(49,'coachB',:B,'coach code, her record in A came first', :'del1' || :'as1' || 'select claim_my_client();' || :'recs');
select pg_temp.try(50,'coachB',:B,'coach code, coach A added her later', :'del2' || :'as2' || 'select claim_my_client();' || :'recs');
select pg_temp.try(51,'coachB',:B,'same, reading her health form', :'del2' || :'as2' || 'select claim_my_client();' || :'forms');
select pg_temp.try(52,'coachB',:B,'same, taking the login off instead', :'off1' || :'as1' || 'select claim_my_client();' || :'recs');
select pg_temp.try(53,'coachB',:B,'same, with an invite link of coach A', :'del1' || :'as1' || 'select claim_client_invite(''invite-token-of-coach-a-v1'');' || :'recs');
select pg_temp.try(54,'coachB',:B,'the login outlives the record', :'del1' || 'reset role; select 1 from auth.users where id=''00000000-0000-4000-8000-0000000000d1''');
select pg_temp.try(55,'coachB',:B,'put a login on the code list','select list_coach_code_login(''00000000-0000-4000-8000-0000000000d3'',''b5555553-1111-4111-8111-111111111111'')');
-- listing a login (the server's own call): refused when it has anything in another workspace
select pg_temp.try(56,'server',null,'list a login whose email is on a record in A','reset role; select 1 where list_coach_code_login(''00000000-0000-4000-8000-0000000000d1'',''b5555551-1111-4111-8111-111111111111'')');
select pg_temp.try(57,'server',null,'list a login in a challenge in A','reset role; insert into challenge_runs(tenant_id,challenge_id,participant_user_id) values (''a1111111-1111-4111-8111-111111111111'',''c1111111-1111-4111-8111-111111111111'',''00000000-0000-4000-8000-0000000000d3''); select 1 where list_coach_code_login(''00000000-0000-4000-8000-0000000000d3'',''b5555553-1111-4111-8111-111111111111'')');
select pg_temp.try(58,'server',null,'list a login with a profile in A','reset role; update profiles set tenant_id=''a1111111-1111-4111-8111-111111111111'' where user_id=''00000000-0000-4000-8000-0000000000d3''; select 1 where list_coach_code_login(''00000000-0000-4000-8000-0000000000d3'',''b5555553-1111-4111-8111-111111111111'')');
select pg_temp.try(59,'server',null,'list a login that is a coach','reset role; select 1 where list_coach_code_login(''00000000-0000-4000-8000-0000000000a1'',''b5555554-1111-4111-8111-111111111111'')');
select pg_temp.try(122,'server',null,'list a login that is only here','reset role; select 1 where list_coach_code_login(''00000000-0000-4000-8000-0000000000d3'',''b5555553-1111-4111-8111-111111111111'')');
select pg_temp.try(118,'clientV2',:D2,'use the app after a coach code','select * from clients where id=''b5555552-1111-4111-8111-111111111111''');
select pg_temp.try(119,'coachB',:B,'remove a client who never had a code: login kept','delete from clients where id=''b5555553-1111-4111-8111-111111111111''; reset role; select 1 from auth.users where id=''00000000-0000-4000-8000-0000000000d3'' and not exists (select 1 from clients where id=''b5555553-1111-4111-8111-111111111111'')');
select pg_temp.try(120,'coachB',:B,'remove a record holding a coach login: login kept','delete from clients where id=''b5555554-1111-4111-8111-111111111111''; reset role; select 1 from auth.users where id=''00000000-0000-4000-8000-0000000000a1'' and not exists (select 1 from clients where id=''b5555554-1111-4111-8111-111111111111'')');
select pg_temp.try(121,'coachB',:B,'later she signs in by email and joins coach A', :'del2' || 'reset role; delete from auth.users where email=''v2@example.invalid''; insert into auth.users(id,email,email_confirmed_at) values (''00000000-0000-4000-8000-0000000000e2'',''v2@example.invalid'',now()); set local role authenticated; select set_config(''request.jwt.claims'',''{"sub":"00000000-0000-4000-8000-0000000000e2","role":"authenticated"}'',true); select claim_my_client();' || :'forms');

-- each check above rolls itself back, so repeat the push save (it sends sms: true) for real;
-- the stored text setting must still be off
select set_config('request.jwt.claims','{"sub":"00000000-0000-4000-8000-0000000000a2","role":"authenticated"}',true);
set local role authenticated;
update clients set notif_channels='{"push":true,"sms":true}' where id='a2222222-1111-4111-8111-111111111111';
reset role;
insert into res select 115,'clientA','push save cannot switch texts on',
  case when notif_channels->>'sms'='false' and notif_channels->>'push'='true' then 'went through, kept off' else 'closed: '||notif_channels::text end
  from clients where id='a2222222-1111-4111-8111-111111111111';
select case when (n<100)=(r like 'closed%') then 'ok ' else 'FAIL ' end||n||' - '||who||': '||what||' -> '||r from res order by n;
do $$ declare bad text; begin
  select string_agg(n::text, ', ' order by n) into bad from res where (n<100)<>(r like 'closed%');
  if bad is not null then raise exception 'TEST FAILED: checks %', bad; end if;
  -- a refusal for the wrong reason (a missing table, a clash of keys) proves nothing; 21 is meant to be refused by column rights
  select string_agg(n||' '||r, '; ' order by n) into bad from res where n < 100 and not (n = 21 and r like '%for table tenants') and r ~* 'does not exist|foreign key|duplicate key|null value|syntax|invalid input|permission denied for (table|schema)';
  if bad is not null then raise exception 'TEST FAILED: refused for the wrong reason: %', bad; end if;
  if (select count(*) from res) <> 82 then raise exception 'TEST FAILED: expected 82 checks, ran %', (select count(*) from res); end if;
end $$;
rollback;
