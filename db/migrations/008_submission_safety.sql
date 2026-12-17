-- At most one live submission per approval (concurrent submit calls cannot both upload); one result row per record;
-- and a submission's identity (run, approval, zip) cannot be changed after the insert-time checks.
create unique index if not exists data_set_submission_one_live_per_approval on dw.data_set_submission (approval_id) where status <> 'failed';
create unique index if not exists record_result_one_per_record on dw.record_result (submission_id, object_name, source_key);

create or replace function dw.submission_identity_fixed() returns trigger language plpgsql as $$
begin
  if new.tenant_id <> old.tenant_id or new.run_id <> old.run_id or new.approval_id <> old.approval_id or new.zip_sha256 <> old.zip_sha256 then
    raise exception 'a submission''s run, approval and zip cannot be changed' using errcode = 'check_violation';
  end if;
  return new;
end $$;
drop trigger if exists submission_identity_fixed on dw.data_set_submission;
create trigger submission_identity_fixed before update on dw.data_set_submission for each row execute function dw.submission_identity_fixed();
