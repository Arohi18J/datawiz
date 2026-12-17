-- P8 review fixes (TDD 10 H5, H11, H12).

-- H5: the app role may only revoke sessions, never extend or un-revoke them.
revoke update on dw.app_session from datawiz_app;
grant update (revoked_at, revoked_by) on dw.app_session to datawiz_app;
create or replace function dw.session_revoke_only() returns trigger language plpgsql as $$
begin
  if old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at then
    raise exception 'a revoked session stays revoked' using errcode = 'check_violation';
  end if;
  return new;
end $$;
drop trigger if exists session_revoke_only on dw.app_session;
create trigger session_revoke_only before update on dw.app_session for each row execute function dw.session_revoke_only();

-- H11: deleting a whole run (cascade) is not a scope change.
create or replace function dw.scope_frozen() returns trigger language plpgsql as $$
declare v_run uuid := coalesce(new.run_id, old.run_id); v_dec text;
begin
  if tg_op = 'DELETE' and not exists (select 1 from dw.migration_run where id = old.run_id) then return old; end if;
  select decision into v_dec from dw.approval where run_id = v_run and gate = 'scope' order by created_at desc, id desc limit 1;
  if v_dec = 'approved' then
    raise exception 'the scope is approved; an approver must go back to the scope stage before it changes' using errcode = 'check_violation';
  end if;
  return coalesce(new, old);
end $$;

-- H12: the four-eyes trigger and the activity screen look audit rows up by target.
create index if not exists audit_log_target on dw.audit_log (tenant_id, target);
