# Tenant isolation rules (check in every review)
1. Every tenant table has `tenant_id uuid not null`, RLS is enabled and forced, and the policy is `tenant_id = current_setting('app.tenant_id')::uuid`.
2. The app connects as `datawiz_app` (NOBYPASSRLS). Migrations run as a separate owner role.
3. Each request or tool call sets `SET LOCAL app.tenant_id` inside a transaction; there is no pooled connection without it.
4. PII columns are encrypted in the application with the tenant DEK; DEKs are versioned and stored wrapped (`tenant_dek`), and change only through `dw.*_current_tenant_dek` functions.
5. Embeddings hold schema-level text only, never row values.
6. File paths resolve under `/data/<tenant_id>/`; reject `..` and absolute paths.
7. Oracle credentials are encrypted per tenant and decrypted only inside oracle-hcm-mcp.
8. Tests: a tenant A session must get 0 rows from tenant B in every table.
9. Every child→parent FK includes tenant_id (composite), because FK checks bypass RLS.
10. Oracle secrets are readable only by the `datawiz_oracle` role.
