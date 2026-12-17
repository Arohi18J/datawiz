-- The SourceSystemOwner written into HDL files. It must be a code in the pod's HRC_SOURCE_SYSTEM_OWNER lookup;
-- HRC_SQLLOADER is seeded on every pod. Admins can change it (Settings); changes are audited by the caller.
alter table dw.tenant_settings add column if not exists source_system_owner text not null default 'HRC_SQLLOADER'
  check (source_system_owner ~ '^[A-Z0-9_]{1,30}$');
grant update (source_system_owner) on dw.tenant_settings to datawiz_app;
