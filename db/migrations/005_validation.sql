-- Stable finding identity, re-validation tracking, and a database backstop for the fixes gate.
alter table dw.validation_issue add column if not exists fingerprint text;
alter table dw.validation_issue add column if not exists last_seen_at timestamptz not null default now();
update dw.validation_issue set fingerprint = code where fingerprint is null;
alter table dw.validation_issue alter column fingerprint set not null;
alter table dw.validation_issue add constraint validation_issue_run_fingerprint_key unique (run_id, fingerprint);
alter table dw.validation_issue drop constraint validation_issue_status_check;
alter table dw.validation_issue add constraint validation_issue_status_check
  check (status in ('open','auto_fixed','manual_fixed','ignored','resolved'));  -- resolved: gone at the latest full re-validation

alter table dw.migration_run add column if not exists validated_at timestamptz;  -- last complete validation saved

-- The fixes gate can be approved only when no error is open and a complete re-validation was saved
-- after the last fix was recorded. The run row is locked so a concurrent fix cannot slip in between.
create or replace function dw.fixes_gate_check() returns trigger language plpgsql as $$
declare v_validated timestamptz; v_open int; v_last_fix timestamptz;
begin
  if new.gate <> 'fixes' or new.decision <> 'approved' then return new; end if;
  select validated_at into v_validated from dw.migration_run where id = new.run_id for update;
  select count(*) into v_open from dw.validation_issue where run_id = new.run_id and severity = 'error' and status = 'open';
  if v_open > 0 then raise exception '% errors are still open', v_open using errcode = 'check_violation'; end if;
  select max(fa.applied_at) into v_last_fix from dw.fix_action fa join dw.validation_issue vi on vi.id = fa.issue_id where vi.run_id = new.run_id;
  if v_validated is null or (v_last_fix is not null and v_last_fix > v_validated) then
    raise exception 'fixes must be re-validated before approval' using errcode = 'check_violation';
  end if;
  return new;
end $$;
drop trigger if exists fixes_gate_check on dw.approval;
create trigger fixes_gate_check before insert on dw.approval for each row execute function dw.fixes_gate_check();
