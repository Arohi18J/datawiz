-- Hardening from TDD review (02-data-model "Proposed" P3, P4, P8).

-- P8: the app role may no longer UPDATE tenant_key directly (it could overwrite wrapped_dek).
revoke update on dw.tenant_key from datawiz_app;
create or replace function dw.shred_current_tenant_key() returns void
language plpgsql security definer set search_path = dw, pg_temp as $$
declare t uuid := dw.current_tenant();
begin
  if t is null then raise exception 'no tenant in context'; end if;
  update dw.tenant_key set wrapped_dek = null, destroyed_at = now() where tenant_id = t;
end $$;
revoke all on function dw.shred_current_tenant_key() from public;
grant execute on function dw.shred_current_tenant_key() to datawiz_app;

-- P4: audit log is immutable for every role, owner included (superusers can still drop the trigger; that is itself logged by pgaudit in prod).
create or replace function dw.audit_immutable() returns trigger language plpgsql as $$
begin raise exception 'audit_log is append-only'; end $$;
create trigger audit_no_update before update or delete on dw.audit_log for each row execute function dw.audit_immutable();
create trigger audit_no_truncate before truncate on dw.audit_log for each statement execute function dw.audit_immutable();

-- P3: a submission must reference the latest decision for gate 'submit' on the same run, and it must be 'approved'
-- with the same zip hash. This is the database backstop behind the MCP tool's own check.
create or replace function dw.submission_requires_approval() returns trigger language plpgsql as $$
declare a dw.approval;
begin
  select * into a from dw.approval where run_id = new.run_id and gate = 'submit' order by created_at desc, id desc limit 1;
  if a.id is null or a.id <> new.approval_id or a.decision <> 'approved' then
    raise exception 'submit gate not approved for run %', new.run_id using errcode = 'P0001';
  end if;
  if a.artifact_sha256 is distinct from new.zip_sha256 then
    raise exception 'approved zip hash does not match submission' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger submission_gate before insert on dw.data_set_submission for each row execute function dw.submission_requires_approval();
