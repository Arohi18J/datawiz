-- Grants for the application role. The role itself is created by db/migrate.js (password from .env.local).
grant usage on schema dw to datawiz_app;
grant select on dw.tenant to datawiz_app;
grant select, insert, update on dw.tenant_key to datawiz_app;
grant select, insert, update, delete on
  dw.app_user, dw.oracle_connection, dw.migration_run, dw.run_stage_state, dw.source_file, dw.source_column,
  dw.entity_relationship, dw.object_scope, dw.validation_issue, dw.fix_action, dw.field_mapping, dw.mapping_memory,
  dw.conversation_memory, dw.hdl_file, dw.data_set_submission, dw.bo_status, dw.record_result
  to datawiz_app;
-- Approvals and audit are append-only for the app.
grant select, insert on dw.approval, dw.audit_log to datawiz_app;
grant usage on sequence dw.audit_log_id_seq to datawiz_app;
grant execute on function dw.current_tenant() to datawiz_app;
grant execute on function dw.provision_tenant(text,text,bytea,text) to datawiz_app;
