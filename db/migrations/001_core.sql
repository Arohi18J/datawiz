-- DataWiz core schema: multi-tenant, RLS-enforced, envelope-encrypted columns (*_enc).
-- Runs as the owner role (dw_owner). The app connects as datawiz_app (NOBYPASSRLS).
create extension if not exists vector;
create extension if not exists pgcrypto;

create schema if not exists dw;

-- Current tenant from the transaction-local setting; NULL (no rows visible) when unset.
create or replace function dw.current_tenant() returns uuid
language sql stable as $$ select nullif(current_setting('app.tenant_id', true), '')::uuid $$;

-- ---------------------------------------------------------------- tenants and keys
create table dw.tenant (
  id          uuid primary key default gen_random_uuid(),
  slug        text not null unique check (slug ~ '^[a-z0-9-]{3,40}$'),
  name        text not null,
  status      text not null default 'active' check (status in ('active','suspended','deleted')),
  created_at  timestamptz not null default now()
);

create table dw.tenant_key (
  tenant_id    uuid primary key references dw.tenant(id),
  wrapped_dek  bytea,                      -- NULL after crypto-shred
  kek_id       text not null,
  created_at   timestamptz not null default now(),
  rotated_at   timestamptz,
  destroyed_at timestamptz
);

create table dw.app_user (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references dw.tenant(id),
  email_hash    text not null,             -- HMAC for lookup; email itself encrypted
  email_enc     bytea not null,
  display_name  text not null,
  role          text not null check (role in ('consultant','approver','viewer','admin')),
  created_at    timestamptz not null default now(),
  unique (tenant_id, email_hash)
);

create table dw.oracle_connection (
  tenant_id     uuid primary key references dw.tenant(id),
  pod_url       text not null check (pod_url ~ '^https://'),
  environment   text not null check (environment in ('test','dev','production')),
  auth_type     text not null check (auth_type in ('basic','oauth_jwt')),
  username_enc  bytea,
  secret_enc    bytea,                     -- password or private key; only oracle-hcm-mcp decrypts
  release       text,
  verified_at   timestamptz,
  updated_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------- runs and state machine
create table dw.migration_run (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references dw.tenant(id),
  name           text not null,
  source_folder  text not null,
  current_stage  text not null default 'ingest'
                 check (current_stage in ('ingest','discover','scope','verify','fix','map','transform','upload','results','closed')),
  status         text not null default 'active' check (status in ('active','waiting_approval','failed','completed','cancelled')),
  created_by     text not null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index on dw.migration_run (tenant_id, created_at desc);

create table dw.run_stage_state (
  run_id       uuid not null references dw.migration_run(id) on delete cascade,
  tenant_id    uuid not null references dw.tenant(id),
  stage        text not null,
  status       text not null check (status in ('pending','running','waiting_approval','done','failed','skipped')),
  started_at   timestamptz,
  finished_at  timestamptz,
  detail       jsonb not null default '{}',
  primary key (run_id, stage)
);

-- ---------------------------------------------------------------- discovery
create table dw.source_file (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references dw.tenant(id),
  run_id      uuid not null references dw.migration_run(id) on delete cascade,
  path        text not null,               -- relative to the tenant sandbox
  format      text not null,
  sha256      text not null,
  size_bytes  bigint not null,
  row_count   bigint,
  col_count   int,
  profile     jsonb not null default '{}', -- schema-level stats only, no values
  unique (run_id, path)
);

create table dw.source_column (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references dw.tenant(id),
  file_id         uuid not null references dw.source_file(id) on delete cascade,
  name            text not null,
  ordinal         int not null,
  inferred_type   text not null,
  null_pct        numeric(5,2),
  distinct_count  bigint,
  is_key          boolean not null default false,
  pii_class       text,                    -- e.g. national_id, email, dob
  samples_enc     bytea,                   -- encrypted sample values
  unique (file_id, name)
);

create table dw.entity_relationship (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references dw.tenant(id),
  run_id       uuid not null references dw.migration_run(id) on delete cascade,
  from_column  uuid not null references dw.source_column(id) on delete cascade,
  to_column    uuid not null references dw.source_column(id) on delete cascade,
  match_pct    numeric(5,2) not null,
  cardinality  text not null,
  note         text
);

create table dw.object_scope (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references dw.tenant(id),
  run_id          uuid not null references dw.migration_run(id) on delete cascade,
  object_name     text not null,
  source_file_id  uuid references dw.source_file(id),
  record_count    bigint not null default 0,
  confidence      numeric(5,2),
  load_wave       int not null,
  included        boolean not null default true,
  unique (run_id, object_name)
);

-- ---------------------------------------------------------------- verification and fixes
create table dw.validation_issue (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references dw.tenant(id),
  run_id          uuid not null references dw.migration_run(id) on delete cascade,
  code            text not null,           -- e.g. V-101
  rule_id         text not null,           -- catalog rule, e.g. LOOKUP_VALUE
  object_name     text not null,
  severity        text not null check (severity in ('error','warning','info')),
  file_id         uuid references dw.source_file(id),
  column_name     text,
  affected_rows   bigint not null,
  title           text not null,
  detail          text not null,
  recommendation  text not null,
  auto_fixable    boolean not null,
  status          text not null default 'open' check (status in ('open','auto_fixed','manual_fixed','ignored')),
  resolved_by     text,
  resolved_at     timestamptz,
  unique (run_id, code)
);

create table dw.fix_action (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references dw.tenant(id),
  issue_id     uuid not null references dw.validation_issue(id) on delete cascade,
  kind         text not null check (kind in ('auto','manual','ignore')),
  payload_enc  bytea,                      -- row-level edits (may contain PII)
  applied_by   text not null,
  applied_at   timestamptz not null default now()
);

create table dw.approval (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references dw.tenant(id),
  run_id           uuid not null references dw.migration_run(id) on delete cascade,
  gate             text not null check (gate in ('scope','fixes','mapping','submit')),
  decision         text not null check (decision in ('approved','rejected','revoked')),
  decided_by       text not null,
  comment          text,
  artifact_sha256  text,                   -- hash of what was approved (mapping set, zip)
  created_at       timestamptz not null default now()
);
create index on dw.approval (run_id, gate, created_at desc);

-- ---------------------------------------------------------------- mapping and memory (pgvector)
create table dw.field_mapping (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references dw.tenant(id),
  run_id            uuid not null references dw.migration_run(id) on delete cascade,
  object_name       text not null,
  source_field      text not null,
  target_attribute  text not null,
  transform         text not null default 'as is',
  confidence        numeric(5,2) not null,
  origin            text not null check (origin in ('auto','user','recalled')),
  updated_by        text,
  updated_at        timestamptz not null default now(),
  unique (run_id, object_name, source_field, target_attribute)
);

-- Reusable per-tenant mapping knowledge. Text is schema-level only (names, types, descriptions).
create table dw.mapping_memory (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references dw.tenant(id),
  object_name       text not null,
  source_signature  text not null,         -- "employees.csv:SEX (text, 3 distinct)"
  target_attribute  text not null,
  transform         text not null,
  approved_count    int not null default 1,
  embedding         vector(1024) not null,
  created_at        timestamptz not null default now(),
  unique (tenant_id, object_name, source_signature, target_attribute)
);
create index on dw.mapping_memory using hnsw (embedding vector_cosine_ops);

create table dw.conversation_memory (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references dw.tenant(id),
  run_id       uuid references dw.migration_run(id) on delete cascade,
  kind         text not null check (kind in ('decision','note','summary')),
  summary      text not null,              -- redacted, no PII
  content_enc  bytea,                      -- full text, encrypted
  embedding    vector(1024) not null,
  created_at   timestamptz not null default now()
);
create index on dw.conversation_memory using hnsw (embedding vector_cosine_ops);

-- ---------------------------------------------------------------- HDL output and Oracle load
create table dw.hdl_file (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references dw.tenant(id),
  run_id        uuid not null references dw.migration_run(id) on delete cascade,
  object_name   text not null,
  file_name     text not null,
  line_count    bigint not null,
  sha256        text not null,
  storage_path  text not null,
  created_at    timestamptz not null default now()
);

create table dw.data_set_submission (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references dw.tenant(id),
  run_id        uuid not null references dw.migration_run(id) on delete cascade,
  approval_id   uuid not null references dw.approval(id),
  transport     text not null check (transport in ('rest','soap')),
  zip_sha256    text not null,
  content_id    text,
  request_id    text,
  status        text not null default 'uploading'
                check (status in ('uploading','submitted','importing','loading','completed','completed_with_errors','failed','stopped')),
  submitted_at  timestamptz not null default now(),
  finished_at   timestamptz
);

create table dw.bo_status (
  submission_id  uuid not null references dw.data_set_submission(id) on delete cascade,
  tenant_id      uuid not null references dw.tenant(id),
  object_name    text not null,
  total          bigint not null,
  imported       bigint not null default 0,
  loaded         bigint not null default 0,
  failed         bigint not null default 0,
  phase          text not null default 'queued',
  updated_at     timestamptz not null default now(),
  primary key (submission_id, object_name)
);

create table dw.record_result (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references dw.tenant(id),
  submission_id  uuid not null references dw.data_set_submission(id) on delete cascade,
  object_name    text not null,
  source_key     text not null,
  oracle_id      text,
  status         text not null check (status in ('loaded','failed')),
  message_enc    bytea                     -- Oracle messages can echo PII values
);
create index on dw.record_result (submission_id, object_name, status);

-- ---------------------------------------------------------------- audit (append-only, hash-chained)
create table dw.audit_log (
  id         bigserial primary key,
  tenant_id  uuid not null references dw.tenant(id),
  at         timestamptz not null default clock_timestamp(),
  actor      text not null,
  action     text not null,
  target     text,
  detail     jsonb not null default '{}',
  prev_hash  text,
  hash       text not null default ''
);
create index on dw.audit_log (tenant_id, id);

create or replace function dw.audit_chain() returns trigger language plpgsql as $$
begin
  perform pg_advisory_xact_lock(hashtext(new.tenant_id::text));
  select hash into new.prev_hash from dw.audit_log where tenant_id = new.tenant_id order by id desc limit 1;
  new.hash := encode(digest(coalesce(new.prev_hash,'') || new.tenant_id::text || new.at::text || new.actor || new.action
                     || coalesce(new.target,'') || new.detail::text, 'sha256'), 'hex');
  return new;
end $$;
create trigger audit_chain before insert on dw.audit_log for each row execute function dw.audit_chain();

-- ---------------------------------------------------------------- row-level security on every tenant table
do $$
declare t text;
begin
  foreach t in array array['tenant_key','app_user','oracle_connection','migration_run','run_stage_state','source_file',
    'source_column','entity_relationship','object_scope','validation_issue','fix_action','approval','field_mapping',
    'mapping_memory','conversation_memory','hdl_file','data_set_submission','bo_status','record_result','audit_log'] loop
    execute format('alter table dw.%I enable row level security', t);
    execute format('alter table dw.%I force row level security', t);
    execute format('create policy tenant_isolation on dw.%I using (tenant_id = dw.current_tenant()) with check (tenant_id = dw.current_tenant())', t);
  end loop;
end $$;
alter table dw.tenant enable row level security;
alter table dw.tenant force row level security;
create policy tenant_self on dw.tenant using (id = dw.current_tenant());

-- Provisioning: the only path to create a tenant from the app role.
create or replace function dw.provision_tenant(p_slug text, p_name text, p_wrapped_dek bytea, p_kek_id text)
returns uuid language plpgsql security definer set search_path = dw, pg_temp as $$
declare v uuid;
begin
  insert into dw.tenant (slug, name) values (p_slug, p_name) returning id into v;
  insert into dw.tenant_key (tenant_id, wrapped_dek, kek_id) values (v, p_wrapped_dek, p_kek_id);
  return v;
end $$;
revoke all on function dw.provision_tenant(text,text,bytea,text) from public;
