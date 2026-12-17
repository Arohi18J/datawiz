-- A short number for every migration, counted per tenant (DW-0001, DW-0002...), so a migration can be found and named
-- in conversation. Given once at creation and never reused; existing runs are numbered in the order they were started.
alter table dw.migration_run add column if not exists run_no integer;
with n as (select id, row_number() over (partition by tenant_id order by created_at, id) rn from dw.migration_run where run_no is null)
update dw.migration_run m set run_no = n.rn + coalesce((select max(run_no) from dw.migration_run x where x.tenant_id = m.tenant_id), 0) from n where m.id = n.id;
alter table dw.migration_run alter column run_no set not null;
create unique index if not exists migration_run_no on dw.migration_run (tenant_id, run_no);
