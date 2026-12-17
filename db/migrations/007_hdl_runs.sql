-- HDL output per run: a rewrite supersedes earlier files; a submission must name the current zip of its run.
alter table dw.hdl_file add column if not exists superseded_at timestamptz;
create index if not exists hdl_file_current on dw.hdl_file (run_id) where superseded_at is null;

create or replace function dw.submission_requires_approval() returns trigger language plpgsql as $$
declare a dw.approval; env text; prod_ok boolean;
begin
  select * into a from dw.approval where run_id = new.run_id and gate = 'submit' order by created_at desc, id desc limit 1;
  if a.id is null or a.id <> new.approval_id or a.decision <> 'approved' then
    raise exception 'submit gate not approved for run %', new.run_id using errcode = 'P0001';
  end if;
  if a.artifact_sha256 is distinct from new.zip_sha256 then
    raise exception 'approved zip hash does not match submission' using errcode = 'P0001';
  end if;
  if not exists (select 1 from dw.hdl_file where run_id = new.run_id and object_name = '(zip)' and sha256 = new.zip_sha256 and superseded_at is null) then
    raise exception 'the zip is not the current HDL output of this run' using errcode = 'P0001';
  end if;
  select environment into env from dw.oracle_connection where tenant_id = new.tenant_id;
  select allow_production_loads into prod_ok from dw.tenant_settings where tenant_id = new.tenant_id;
  if env = 'production' and not coalesce(prod_ok, false) then
    raise exception 'production loads are disabled for this tenant' using errcode = 'P0001';
  end if;
  return new;
end $$;

-- Approved mappings stay frozen, except when the whole run (or tenant) is being deleted.
create or replace function dw.mapping_locked() returns trigger language plpgsql as $$
declare v_run uuid := coalesce(new.run_id, old.run_id); v_dec text;
begin
  if tg_op = 'DELETE' and not exists (select 1 from dw.migration_run where id = v_run) then return old; end if;
  select decision into v_dec from dw.approval where run_id = v_run and gate = 'mapping' order by created_at desc, id desc limit 1;
  if v_dec = 'approved' then raise exception 'mapping is approved and locked' using errcode = 'check_violation'; end if;
  return coalesce(new, old);
end $$;
