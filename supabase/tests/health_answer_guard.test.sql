-- A server-side caller may add a health answer and never take one away, and every change is recorded.
-- Run on a local or throwaway database with every migration applied. One transaction, rolled back.
-- Made-up people. Stops at the first broken promise.
\set ON_ERROR_STOP on
begin;
create function pg_temp.id(n int) returns uuid language sql immutable as $$ select ('f9300000-0000-4000-a000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.must(ok boolean, what text) returns void language plpgsql as $$
  begin if ok is distinct from true then raise exception 'TEST FAILED: %', what; end if; end $$;
-- Run as a role, the way a request does. Returns 'ok' or the error.
create function pg_temp.as_role(p_role text, p_uid uuid, q text) returns text language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_strip_nulls(json_build_object('sub', p_uid, 'role', p_role))::text, true);
  perform set_config('role', p_role, true);
  execute q;
  perform set_config('role', 'none', true); perform set_config('request.jwt.claims', '', true);
  return 'ok';
exception when others then return sqlerrm; end $$;
create function pg_temp.server(q text) returns text language sql as $$ select pg_temp.as_role('service_role', null, q) $$;
create function pg_temp.coach(q text) returns text language sql as $$ select pg_temp.as_role('authenticated', pg_temp.id(901), q) $$;
create function pg_temp.log(c int) returns bigint language sql as $$ select count(*) from health_answer_changes where client_id = pg_temp.id(c) $$;

grant select, insert, update, delete on intake_forms to service_role, authenticated;
insert into tenants(id, slug) values (pg_temp.id(1), 'hag'), (pg_temp.id(2), 'hag-other');
insert into auth.users(id, email) values (pg_temp.id(901), 'hag-coach@example.test'), (pg_temp.id(902), 'hag-other@example.test');
insert into profiles(user_id, tenant_id, role) values (pg_temp.id(901), pg_temp.id(1), 'coach'), (pg_temp.id(902), pg_temp.id(2), 'coach')
  on conflict (user_id) do update set tenant_id = excluded.tenant_id, role = excluded.role;
insert into clients(id, tenant_id, display_name, status) select pg_temp.id(n), pg_temp.id(1), 'Person ' || n, 'active' from generate_series(10, 20) n;
-- 10 to 16: a submitted screen with a yes and a medication
insert into intake_forms(id, tenant_id, client_id, token, status, answers, health_flags, submitted_at)
  select pg_temp.id(100 + n), pg_temp.id(1), pg_temp.id(n), 'hag-' || n, 'submitted',
         '{"goal":"maintain","parq_chest_pain":true,"pregnant":false,"medications":"Lisinopril 10mg"}', '["parq_chest_pain","medication_disclosed"]', now() - interval '1 day'
    from generate_series(10, 16) n;
select pg_temp.must(pg_temp.log(10) = 1, 'a new screen is on the record');

\set kept '\'^A health answer can be added here, never taken away\''
-- == a server-side caller can't take anything away ==
select pg_temp.must(pg_temp.server(format($q$update intake_forms set answers = answers || '{"parq_chest_pain":false}', health_flags='["medication_disclosed"]' where id=%L$q$, pg_temp.id(110))) ~ :kept, 'yes to no');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set answers = answers - 'parq_chest_pain' where id=%L$q$, pg_temp.id(110))) ~ :kept, 'yes to unanswered');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set health_flags='[]' where id=%L$q$, pg_temp.id(110))) ~ :kept, 'flags alone');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set health_flags='null' where id=%L$q$, pg_temp.id(110))) ~ :kept, 'flags to null');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set answers = answers || '{"medications":"vitamins"}' where id=%L$q$, pg_temp.id(110))) ~ :kept, 'a medication note replaced');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set status='pending' where id=%L$q$, pg_temp.id(110))) ~ :kept, 'unsubmitted');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set submitted_at = now() - interval '9 years' where id=%L$q$, pg_temp.id(110))) ~ :kept, 'dated back');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set client_id=%L where id=%L$q$, pg_temp.id(17), pg_temp.id(110))) ~ :kept, 'moved to someone else');
select pg_temp.must(pg_temp.server(format($q$delete from intake_forms where id=%L$q$, pg_temp.id(110))) ~ :kept, 'deleted');
select pg_temp.must(pg_temp.server(format($q$insert into intake_forms(tenant_id,client_id,token,status,answers,health_flags,submitted_at) values (%L,%L,'hag-new','submitted','{"parq_chest_pain":false}','[]',now())$q$, pg_temp.id(1), pg_temp.id(10))) ~ :kept, 'covered by a new clear screen');
select pg_temp.must(pg_temp.log(10) = 1 and health_flags = '["parq_chest_pain","medication_disclosed"]' and answers->>'parq_chest_pain' = 'true', 'nothing moved') from intake_forms where id = pg_temp.id(110);

insert into intake_forms(id, tenant_id, client_id, token, status, answers, health_flags, submitted_at) values
  (pg_temp.id(210), pg_temp.id(1), pg_temp.id(16), 'hag-older-clear', 'submitted', '{"parq_chest_pain":false}', '[]', now() - interval '90 days'),
  (pg_temp.id(219), pg_temp.id(1), pg_temp.id(19), 'hag-null', 'submitted', '{"parq_chest_pain":false}', 'null', now());
select pg_temp.must(pg_temp.server(format($q$update intake_forms set submitted_at = now() where id=%L$q$, pg_temp.id(210))) ~ :kept, 'an older clear screen moved to the top');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set created_at = now() + interval '1 day' where id=%L$q$, pg_temp.id(210))) ~ :kept, 'the tie-break date');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set health_flags = '[]' where id=%L$q$, pg_temp.id(219))) ~ :kept, 'unreadable flags made clear');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set answers = answers || '{"medications":"Not taking Lisinopril 10mg"}' where id=%L$q$, pg_temp.id(110))) ~ :kept, 'a medication note turned round');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set answers = answers || '{"medications":["Lisinopril 10mg"]}' where id=%L$q$, pg_temp.id(110))) ~ :kept, 'a medication note hidden in a list');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set answers = answers || '{"medications":"Lisinopril 10mgs"}' where id=%L$q$, pg_temp.id(110))) ~ :kept, 'a medication note changed at its end');
select pg_temp.must(pg_temp.server('truncate intake_forms cascade') ~ 'permission denied', 'emptied in one go');

insert into intake_forms(id, tenant_id, client_id, token, status, answers, health_flags, submitted_at) values
  (pg_temp.id(220), pg_temp.id(1), pg_temp.id(20), 'hag-none', 'submitted', '{"medications":"None."}', '[]', now());
select pg_temp.must(pg_temp.server(format($q$update intake_forms set answers = answers || '{"medications":"Lisinopril"}', health_flags='["medication_disclosed"]' where id=%L$q$, pg_temp.id(220))) = 'ok', 'a plain none is not a medication');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set answers = answers || '{"medications":"none"}' where id=%L$q$, pg_temp.id(220))) ~ :kept, 'a medication turned into none');

select pg_temp.must(pg_temp.server(format($q$update intake_forms set health_flags = health_flags || '["health_screen_not_checked"]' where id=%L$q$, pg_temp.id(220))) = 'ok', 'the not-checked mark goes on');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set health_flags = '[]' where id=%L$q$, pg_temp.id(220))) ~ :kept, 'and does not take a real flag off with it');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set health_flags = '["medication_disclosed"]' where id=%L$q$, pg_temp.id(220))) = 'ok', 'the not-checked mark comes off');

-- == it can still add, and edit everything else ==
select pg_temp.must(pg_temp.server(format($q$update intake_forms set answers = answers || '{"goal":"recomp"}' where id=%L$q$, pg_temp.id(111))) = 'ok', 'a goal edit');
select pg_temp.must(pg_temp.log(11) = 1, 'a goal edit is not a health change');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set answers = answers || '{"pregnant":true,"medications":"Lisinopril 10mg, metformin"}', health_flags='["parq_chest_pain","medication_disclosed","pregnancy"]' where id=%L$q$, pg_temp.id(111))) = 'ok', 'a yes added');
select pg_temp.must(count(*) = 1, 'who, when, before and after') from health_answer_changes
 where client_id = pg_temp.id(11) and action = 'update' and actor_role = 'service_role' and actor_user is null and changed_at is not null
   and before->>'pregnant' = 'false' and after->>'pregnant' = 'true' and before->>'medications' = 'Lisinopril 10mg' and jsonb_array_length(after->'health_flags') = 3;
select pg_temp.must(pg_temp.server(format($q$insert into intake_forms(tenant_id,client_id,token,status,answers,health_flags,submitted_at) values (%L,%L,'hag-first','submitted','{"parq_chest_pain":false}','[]',now())$q$, pg_temp.id(1), pg_temp.id(18))) = 'ok', 'a first screen keyed in');

-- == a sent form may say no, and it is recorded (the database can't see who filled it in) ==
insert into intake_forms(id, tenant_id, client_id, token, status) values (pg_temp.id(212), pg_temp.id(1), pg_temp.id(12), 'hag-form', 'pending');
select pg_temp.must(pg_temp.log(12) = 1, 'an unsent form is not a change');
select pg_temp.must(pg_temp.server(format($q$update intake_forms set status='submitted', submitted_at=now(), answers='{"parq_chest_pain":false}', health_flags='[]' where id=%L$q$, pg_temp.id(212))) = 'ok', 'a sent form');
select pg_temp.must(before->>'parq_chest_pain' = 'true' and after->>'parq_chest_pain' = 'false', 'the form is recorded against the last screen') from health_answer_changes where intake_id = pg_temp.id(212);

-- == a signed-in coach still can, and it is recorded with their name ==
select pg_temp.must(pg_temp.coach(format($q$update intake_forms set answers = answers || '{"parq_chest_pain":false}', health_flags='["medication_disclosed"]' where id=%L$q$, pg_temp.id(113))) = 'ok', 'the coach in the app');
select pg_temp.must(health_flags = '["medication_disclosed"]', 'the coach''s edit landed') from intake_forms where id = pg_temp.id(113);
select pg_temp.must(count(*) = 1, 'the coach is named') from health_answer_changes where client_id = pg_temp.id(13) and actor_user = pg_temp.id(901) and actor_role = 'authenticated' and before->>'parq_chest_pain' = 'true' and after->>'parq_chest_pain' = 'false';
select pg_temp.must(pg_temp.coach(format($q$select review_health_screen(%L, '["parq_chest_pain","medication_disclosed"]', 'doctor letter on file')$q$, pg_temp.id(114))) = 'ok', 'the review button');
select pg_temp.must(count(*) = 1, 'reviewed') from health_screen_reviews where intake_id = pg_temp.id(114);

-- == nobody edits the record, and only that coach reads it ==
select pg_temp.must(pg_temp.server('delete from health_answer_changes') ~ 'permission denied' and pg_temp.server('update health_answer_changes set after = null') ~ 'permission denied', 'server can''t edit the record');
select pg_temp.must(pg_temp.coach('delete from health_answer_changes') ~ 'permission denied', 'coach can''t edit the record');
select pg_temp.must(pg_temp.coach('do $d$ begin if (select count(*) from health_answer_changes) = 0 then raise exception ''none''; end if; end $d$') = 'ok', 'the coach reads it');
select pg_temp.must(pg_temp.as_role('authenticated', pg_temp.id(902), 'do $d$ begin if (select count(*) from health_answer_changes) > 0 then raise exception ''leak''; end if; end $d$') = 'ok', 'another coach reads nothing');

-- == an old form under the wrong coach never copies the client's answers into that coach's record ==
alter table intake_forms disable trigger trg_client_in_tenant;
insert into intake_forms(id, tenant_id, client_id, token, status) values (pg_temp.id(302), pg_temp.id(2), pg_temp.id(10), 'hag-wrong-coach', 'pending');
alter table intake_forms enable trigger trg_client_in_tenant;
update intake_forms set status = 'submitted', submitted_at = now(), answers = '{"parq_chest_pain":false}', health_flags = '[]' where id = pg_temp.id(302);
select pg_temp.must(before is null, 'another coach''s record holds none of it') from health_answer_changes where intake_id = pg_temp.id(302);

-- == removing a person by hand still works, and takes their record with them ==
delete from intake_forms where client_id = pg_temp.id(15);
select pg_temp.must(count(*) = 1, 'a delete by hand is recorded') from health_answer_changes where client_id = pg_temp.id(15) and action = 'delete' and after is null;
delete from clients where id = pg_temp.id(15);
select pg_temp.must(pg_temp.log(15) = 0, 'gone with the person');
\echo ok - health answers are kept and recorded
rollback;
