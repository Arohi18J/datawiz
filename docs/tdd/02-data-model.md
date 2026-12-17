# TDD 02: Data model
Summary: Schema `dw` in Postgres 16 with pgvector, defined in `db/migrations/001_core.sql` (tables) and `002_app_role.sql` (grants). 21 tables, all under forced RLS using `dw.current_tenant()`.
Encrypted columns end in `_enc` (AES-256-GCM, per-tenant DEK). Vectors are `vector(1024)` with HNSW cosine indexes on `mapping_memory` and `conversation_memory`.
`run_stage_state` holds one row per (run, stage); gates are rows in `approval`. Tables or columns the SQL lacks are listed under "Proposed" only.

Status: draft (sonnet, 2026-12-11). Source of truth is the SQL; this file describes it as read on 2026-12-11.

## 1. Conventions
- Schema `dw`; extensions `vector`, `pgcrypto`. Primary keys are `uuid default gen_random_uuid()` unless noted.
- `dw.current_tenant()` returns `nullif(current_setting('app.tenant_id', true), '')::uuid`, so an unset setting gives NULL and matches no rows.
- RLS (all tables except `tenant`): `ENABLE` + `FORCE`, policy `tenant_isolation` with `USING` and `WITH CHECK` of `tenant_id = dw.current_tenant()`. `tenant` has policy `tenant_self` (`id = dw.current_tenant()`), also forced.
- Roles: migrations run as the owner role (the SQL comment calls it `dw_owner`); the app connects as `datawiz_app` (NOBYPASSRLS), created by `db/migrate.js`, which `002` grants to.
- "Enc" below means the app encrypts before insert and decrypts after select (TDD 03 section 2).

## 2. Tables

### 2.1 Tenants, keys, users

| Table | Columns (type, notes) | Keys and constraints | RLS | Encrypted |
|---|---|---|---|---|
| `tenant` | `id`, `slug` text, `name` text, `status` text default `active` (`active`,`suspended`,`deleted`), `created_at` | PK `id`; `slug` unique, check `^[a-z0-9-]{3,40}$` | `tenant_self` on `id` | none |
| `tenant_key` | `tenant_id`, `wrapped_dek` bytea (NULL after shred), `kek_id` text, `created_at`, `rotated_at`, `destroyed_at` | PK `tenant_id` (so one DEK row per tenant) FK `tenant` | `tenant_isolation` | `wrapped_dek` is the DEK wrapped by the KMS KEK, not column-encrypted |
| `app_user` | `id`, `tenant_id`, `email_hash` text (HMAC for lookup), `email_enc` bytea, `display_name`, `role` (`consultant`,`approver`,`viewer`,`admin`), `created_at` | PK `id`; unique `(tenant_id, email_hash)`; FK `tenant` | `tenant_isolation` | `email_enc` |
| `oracle_connection` | `tenant_id`, `pod_url` (must match `^https://`), `environment` (`test`,`dev`,`production`), `auth_type` (`basic`,`oauth_jwt`), `username_enc`, `secret_enc`, `release`, `verified_at`, `updated_at` | PK `tenant_id` (one connection per tenant); FK `tenant` | `tenant_isolation` | `username_enc`, `secret_enc` (password or private key; decrypted only in oracle-hcm-mcp) |

### 2.2 Runs

| Table | Columns | Keys and constraints | RLS | Encrypted |
|---|---|---|---|---|
| `migration_run` | `id`, `tenant_id`, `name`, `source_folder`, `current_stage` default `ingest` (`ingest`,`discover`,`scope`,`verify`,`fix`,`map`,`transform`,`upload`,`results`,`closed`), `status` default `active` (`active`,`waiting_approval`,`failed`,`completed`,`cancelled`), `created_by` text, `created_at`, `updated_at` | PK `id`; FK `tenant`; index `(tenant_id, created_at desc)` | `tenant_isolation` | none |
| `run_stage_state` | `run_id`, `tenant_id`, `stage` text, `status` (`pending`,`running`,`waiting_approval`,`done`,`failed`,`skipped`), `started_at`, `finished_at`, `detail` jsonb default `{}` | PK `(run_id, stage)`; FK `migration_run` on delete cascade; FK `tenant`. `stage` has no CHECK | `tenant_isolation` | none (`detail` must stay free of PII) |

### 2.3 Discovery and scope

| Table | Columns | Keys and constraints | RLS | Encrypted |
|---|---|---|---|---|
| `source_file` | `id`, `tenant_id`, `run_id`, `path` (relative to sandbox), `format`, `sha256`, `size_bytes`, `row_count`, `col_count`, `profile` jsonb (schema-level stats, no values) | PK `id`; unique `(run_id, path)`; FK run (cascade) | `tenant_isolation` | none |
| `source_column` | `id`, `tenant_id`, `file_id`, `name`, `ordinal`, `inferred_type`, `null_pct` numeric(5,2), `distinct_count`, `is_key` bool, `pii_class` text, `samples_enc` | PK `id`; unique `(file_id, name)`; FK file (cascade) | `tenant_isolation` | `samples_enc` |
| `entity_relationship` | `id`, `tenant_id`, `run_id`, `from_column`, `to_column` (both FK `source_column`, cascade), `match_pct` numeric(5,2), `cardinality` text, `note` | PK `id` | `tenant_isolation` | none |
| `object_scope` | `id`, `tenant_id`, `run_id`, `object_name`, `source_file_id` (nullable FK), `record_count`, `confidence`, `load_wave` int, `included` bool default true | PK `id`; unique `(run_id, object_name)` | `tenant_isolation` | none |

`load_wave` carries the dependency order (Location before Worker before Salary).

### 2.4 Verification, fixes, approvals

| Table | Columns | Keys and constraints | RLS | Encrypted |
|---|---|---|---|---|
| `validation_issue` | `id`, `tenant_id`, `run_id`, `code` (for example V-101), `rule_id`, `object_name`, `severity` (`error`,`warning`,`info`), `file_id` (nullable), `column_name`, `affected_rows`, `title`, `detail`, `recommendation`, `auto_fixable` bool, `status` default `open` (`open`,`auto_fixed`,`manual_fixed`,`ignored`), `resolved_by`, `resolved_at` | PK `id`; unique `(run_id, code)` | `tenant_isolation` | none (`detail` and `recommendation` must be written without PII values) |
| `fix_action` | `id`, `tenant_id`, `issue_id`, `kind` (`auto`,`manual`,`ignore`), `payload_enc`, `applied_by`, `applied_at` | PK `id`; FK issue (cascade) | `tenant_isolation` | `payload_enc` (row-level edits) |
| `approval` | `id`, `tenant_id`, `run_id`, `gate` (`scope`,`fixes`,`mapping`,`submit`), `decision` (`approved`,`rejected`,`revoked`), `decided_by` text, `comment`, `artifact_sha256`, `created_at` | PK `id`; index `(run_id, gate, created_at desc)`; FK run (cascade) | `tenant_isolation` | none |

Approvals are an event log: the effective state of a gate is the latest row for `(run_id, gate)`; it is open only if that row is `approved` and its `artifact_sha256` matches the current artifact. The app role has SELECT and INSERT only (no UPDATE or DELETE).

### 2.5 Mapping and memory (pgvector)

| Table | Columns | Keys and constraints | RLS | Encrypted |
|---|---|---|---|---|
| `field_mapping` | `id`, `tenant_id`, `run_id`, `object_name`, `source_field`, `target_attribute`, `transform` default `as is`, `confidence` numeric(5,2), `origin` (`auto`,`user`,`recalled`), `updated_by`, `updated_at` | PK `id`; unique `(run_id, object_name, source_field, target_attribute)` | `tenant_isolation` | none |
| `mapping_memory` | `id`, `tenant_id`, `object_name`, `source_signature` (such as `employees.csv:SEX (text, 3 distinct)`), `target_attribute`, `transform`, `approved_count` default 1, `embedding vector(1024)`, `created_at` | PK `id`; unique `(tenant_id, object_name, source_signature, target_attribute)`; **HNSW `vector_cosine_ops` on `embedding`** | `tenant_isolation` | none; text is schema-level only |
| `conversation_memory` | `id`, `tenant_id`, `run_id` (nullable FK, cascade), `kind` (`decision`,`note`,`summary`), `summary` (redacted), `content_enc`, `embedding vector(1024)`, `created_at` | PK `id`; **HNSW `vector_cosine_ops` on `embedding`** | `tenant_isolation` | `content_enc` |

Notes: the HNSW indexes are not tenant-partitioned; the RLS predicate filters after the ANN scan, so a query may return fewer than k rows for small tenants (use a larger `ef_search` or over-fetch). The embedding model must output 1024 dimensions. There is no `mapping_embedding` table; embeddings live on `mapping_memory`, and `field_mapping` has no vector column.

### 2.6 HDL output and Oracle load

| Table | Columns | Keys and constraints | RLS | Encrypted |
|---|---|---|---|---|
| `hdl_file` | `id`, `tenant_id`, `run_id`, `object_name`, `file_name`, `line_count`, `sha256`, `storage_path`, `created_at` | PK `id` | `tenant_isolation` | none (the file itself is encrypted on disk) |
| `data_set_submission` | `id`, `tenant_id`, `run_id`, `approval_id` (NOT NULL FK `approval`), `transport` (`rest`,`soap`), `zip_sha256`, `content_id`, `request_id`, `status` default `uploading` (`uploading`,`submitted`,`importing`,`loading`,`completed`,`completed_with_errors`,`failed`,`stopped`), `submitted_at`, `finished_at` | PK `id` | `tenant_isolation` | none |
| `bo_status` | `submission_id`, `tenant_id`, `object_name`, `total`, `imported`, `loaded`, `failed` (all bigint), `phase` default `queued`, `updated_at` | PK `(submission_id, object_name)`; FK submission (cascade) | `tenant_isolation` | none |
| `record_result` | `id`, `tenant_id`, `submission_id`, `object_name`, `source_key`, `oracle_id`, `status` (`loaded`,`failed`), `message_enc` | PK `id`; index `(submission_id, object_name, status)` | `tenant_isolation` | `message_enc` |

`data_set_submission.approval_id` is NOT NULL, so a submission row cannot exist without a referenced approval row. The SQL does not check that the approval is for the `submit` gate, is `approved`, or has a matching hash; that check must live in oracle-hcm-mcp (see Proposed).

### 2.7 Audit

| Table | Columns | Keys | RLS | Encrypted |
|---|---|---|---|---|
| `audit_log` | `id` bigserial, `tenant_id`, `at` timestamptz default `clock_timestamp()`, `actor`, `action`, `target`, `detail` jsonb, `prev_hash`, `hash` text | PK `id`; index `(tenant_id, id)` | `tenant_isolation` | none (`detail` must not hold PII) |

Trigger `audit_chain` (BEFORE INSERT, per row): takes `pg_advisory_xact_lock(hashtext(tenant_id))`, sets `prev_hash` to the tenant's latest `hash`, and sets `hash = sha256(prev_hash || tenant_id || at || actor || action || target || detail)`. The app role has SELECT and INSERT only. Its sequence `dw.audit_log_id_seq` is granted for usage.

## 3. Functions and grants (`002_app_role.sql`)

| Object | Grant to `datawiz_app` |
|---|---|
| schema `dw` | USAGE |
| `tenant` | SELECT |
| `tenant_key` | SELECT, INSERT, UPDATE |
| `app_user`, `oracle_connection`, `migration_run`, `run_stage_state`, `source_file`, `source_column`, `entity_relationship`, `object_scope`, `validation_issue`, `fix_action`, `field_mapping`, `mapping_memory`, `conversation_memory`, `hdl_file`, `data_set_submission`, `bo_status`, `record_result` | SELECT, INSERT, UPDATE, DELETE |
| `approval`, `audit_log` | SELECT, INSERT only |
| `dw.current_tenant()` | EXECUTE |
| `dw.provision_tenant(slug, name, wrapped_dek, kek_id)` | EXECUTE (SECURITY DEFINER, `search_path = dw, pg_temp`, revoked from public). Inserts `tenant` and `tenant_key` and returns the id |

## 4. run_stage_state machine

Two levels: `migration_run.current_stage` and `status` give the run-level position; one `run_stage_state` row per stage (inserted as `pending` when the run is created) gives the per-stage state.

Stages (the CHECK on `migration_run.current_stage`): `ingest`, `discover`, `scope`, `verify`, `fix`, `map`, `transform`, `upload`, `results`, `closed`. Mapping to the ten product stages: 1 ingest, 2 discover, 3 scope (target detection), 4 verify, 5 fix, 6 map, 7 transform, 8 and 9 both under `upload` (submit and track), 10 results.

Stage status transitions:

```
 pending --> running --> done
               |   \--> waiting_approval --(approved)--> done
               |                         \-(rejected)--> pending (re-run the proposing stage)
               \--> failed --(retry)--> running
 pending --> skipped        (for example, no fixes needed)
```

| Gate | Stage that waits | Approval row required (`gate`) | Artifact hashed in `artifact_sha256` |
|---|---|---|---|
| scope | `scope` | `scope` | Included objects and file list (from `object_scope`) |
| fixes | `fix` | `fixes` | Set of `fix_action` ids and resulting file hashes |
| mapping | `map` | `mapping` | Serialized `field_mapping` rows for the run |
| submit | `upload` | `submit` | `data_set_submission.zip_sha256` |

Run-level rules: when any stage is `waiting_approval`, `migration_run.status = 'waiting_approval'`; `failed` stage sets run `failed`; the final stage `done` sets `completed`; `current_stage` advances only after the previous stage is `done` or `skipped`. A rejected or revoked approval, or a changed artifact hash, moves the gate's stage back to `waiting_approval` and marks later stages `pending`. `detail` holds non-PII progress such as counters, attempt number and error codes. Because `stage` and the transitions have no database constraint beyond the status CHECK, the transition logic lives in store-mcp (TDD 01 section 3).

## 5. Entity relationships (summary)

```
tenant 1-1 tenant_key, 1-1 oracle_connection, 1-n app_user, 1-n migration_run
migration_run 1-n run_stage_state | source_file | object_scope | validation_issue | approval
              | field_mapping | hdl_file | data_set_submission | entity_relationship
source_file 1-n source_column ; source_column n-n source_column via entity_relationship
validation_issue 1-n fix_action
approval 1-n data_set_submission (approval_id) ; data_set_submission 1-n bo_status, record_result
tenant 1-n mapping_memory, conversation_memory (conversation_memory may link a run)
```

## 6. Proposed (not in the SQL today)

| # | Proposal | Reason |
|---|---|---|
| P1 | Job queue table (`job`: id, tenant_id, run_id, kind, status, attempts, locked_at, payload) claimed with `FOR UPDATE SKIP LOCKED` | Architecture (TDD 01) uses a Postgres worker queue; no table exists |
| P2 | `tenant_key.key_version` and a multi-row key table (or `tenant_key_version`) | Supports DEK rotation with decrypt-only old versions; today `tenant_key` has one row per tenant and the ciphertext format needs a key id |
| P3 | Trigger or constraint on `data_set_submission` that its `approval_id` has `gate='submit'`, `decision='approved'`, same `run_id` and `artifact_sha256 = zip_sha256`, and is the latest approval for that gate | Database backstop for gate 4 |
| P4 | Trigger on `run_stage_state` / `migration_run` rejecting moves past a gate without a current approval; CHECK on `stage` values | Database backstop and consistency with `migration_run.current_stage` |
| P5 | Audit immutability trigger blocking UPDATE, DELETE and TRUNCATE for all roles including owner; verifier function recomputing the chain | Grants already block the app role; owner can still alter rows |
| P6 | Split grants so `oracle_connection` is readable only by a dedicated oracle-hcm-mcp role (for example `datawiz_oracle`) | Today `datawiz_app` can select `secret_enc`; encryption protects it only if the DEK is not available to the other services |
| P7 | Separate `tenant_setting` (or columns) for `allow_raw_pii_to_llm`, `submit_gate_relaxed`, retention days | Referenced in TDD 03; no storage yet |
| P8 | Revoke UPDATE on `tenant_key` after provisioning except through a `SECURITY DEFINER` shred/rotate function | The app role currently can overwrite `wrapped_dek` |
| P9 | Role `operator` or rename mapping to current roles (`consultant`, `approver`, `viewer`, `admin`) in TDD 01/03 | Documentation consistency |
| P10 | `source_column` composite FK `(tenant_id, file_id)` pattern, or triggers, so child rows cannot reference another tenant's parent | Foreign keys check existence ignoring RLS; a bug could link across tenants |
| P11 | `mapping_memory` partial HNSW per tenant or `ef_search` guidance; `audit_log` partitioning by month | Performance at scale |
