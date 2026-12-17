-- Oracle credentials typed in the web app are encrypted and stored by oracle-hcm-mcp (role datawiz_oracle), the only
-- component that handles them; the API only passes them through. The app role keeps its write-only path for the CLI.
grant execute on function dw.set_oracle_connection(text,text,text,bytea,bytea) to datawiz_oracle;
grant insert on dw.audit_log to datawiz_oracle;
grant usage on sequence dw.audit_log_id_seq to datawiz_oracle;
