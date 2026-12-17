-- Mappings are per source file and carry a structured transform; approved mappings are frozen and fingerprinted.
alter table dw.field_mapping add column if not exists source_path text not null default '';
alter table dw.field_mapping add column if not exists transform_spec jsonb not null default '{}'::jsonb;
do $$ declare c text; begin
  select conname into c from pg_constraint where conrelid = 'dw.field_mapping'::regclass and contype = 'u' and array_length(conkey, 1) = 4;
  if c is not null then execute format('alter table dw.field_mapping drop constraint %I', c); end if;
end $$;
alter table dw.field_mapping add constraint field_mapping_unique_target unique (run_id, object_name, source_path, source_field, target_attribute);

-- Once a person approves the mapping gate, mappings cannot change until the approval is revoked.
create or replace function dw.mapping_locked() returns trigger language plpgsql as $$
declare v_run uuid := coalesce(new.run_id, old.run_id); v_dec text;
begin
  select decision into v_dec from dw.approval where run_id = v_run and gate = 'mapping' order by created_at desc, id desc limit 1;
  if v_dec = 'approved' then raise exception 'mapping is approved and locked' using errcode = 'check_violation'; end if;
  return coalesce(new, old);
end $$;
drop trigger if exists mapping_locked on dw.field_mapping;
create trigger mapping_locked before insert or update or delete on dw.field_mapping for each row execute function dw.mapping_locked();

-- A mapping approval must name the digest of the mapping set the person saw.
create or replace function dw.mapping_gate_check() returns trigger language plpgsql as $$
begin
  if new.gate = 'mapping' and new.decision = 'approved' and new.artifact_sha256 is null then
    raise exception 'mapping approval needs the digest of the approved mappings' using errcode = 'check_violation';
  end if;
  return new;
end $$;
drop trigger if exists mapping_gate_check on dw.approval;
create trigger mapping_gate_check before insert on dw.approval for each row execute function dw.mapping_gate_check();
