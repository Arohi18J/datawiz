-- Fields Oracle said its HDL file for an object does not have ("the X attribute is unknown for V2 version of the Y business
-- object"), learned per project when a person accepts the fix, so DataWiz leaves them out of every later file. {object: [field]}.
alter table dw.tenant_settings add column if not exists hdl_omit jsonb not null default '{}'::jsonb;
grant update (hdl_omit) on dw.tenant_settings to datawiz_app;
