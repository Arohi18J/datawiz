-- Projects: each project is a tenant (its own Oracle instance, files, runs, people and key), so isolation is unchanged.
-- A project lists the projects linked to it; a person may switch only to a linked project where an enabled account with
-- the same email exists (checked by the server with each project's own lookup key). Links are kept on both sides.
create table if not exists dw.project_link (
  tenant_id        uuid not null references dw.tenant(id),
  linked_tenant_id uuid not null references dw.tenant(id),
  created_by       text not null,
  created_at       timestamptz not null default now(),
  primary key (tenant_id, linked_tenant_id),
  check (tenant_id <> linked_tenant_id)
);
alter table dw.project_link enable row level security;
alter table dw.project_link force row level security;
drop policy if exists tenant_isolation on dw.project_link;
create policy tenant_isolation on dw.project_link using (tenant_id = dw.current_tenant()) with check (tenant_id = dw.current_tenant());
grant select, insert, delete on dw.project_link to datawiz_app;
