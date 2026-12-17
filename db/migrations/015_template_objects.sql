-- Business objects a project adds from Oracle HDL file templates (D-049). The parsed components and attributes are kept,
-- not the file: a template holds names only, no records. Built-in objects cannot be replaced.
create table if not exists dw.template_object (
  tenant_id        uuid not null references dw.tenant(id),
  name             text not null check (name ~ '^[A-Z][A-Za-z0-9]{1,79}$'),
  file_name        text not null,
  components       jsonb not null,
  template_sha256  text not null,
  created_by       text not null,
  created_at       timestamptz not null default now(),
  primary key (tenant_id, name)
);
alter table dw.template_object enable row level security;
alter table dw.template_object force row level security;
drop policy if exists tenant_isolation on dw.template_object;
create policy tenant_isolation on dw.template_object using (tenant_id = dw.current_tenant()) with check (tenant_id = dw.current_tenant());
grant select, insert, delete on dw.template_object to datawiz_app;
