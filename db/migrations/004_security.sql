-- Security follow-ups from TDD 02 "Proposed": P10 tenant-safe foreign keys, P6 credentials role,
-- P2 versioned data keys with rotation and KEK rewrap, P7 tenant settings.

-- ---------------------------------------------------------------- P10: composite (tenant_id, id) foreign keys
-- Foreign-key checks bypass RLS, so a single-column FK lets tenant B reference tenant A's row ids.
-- Every child→parent FK now includes tenant_id, so a reference across tenants is impossible.
do $$
declare r record; parent_cols text; on_del text;
begin
  for r in
    select con.conname, cl.relname child, pcl.relname parent, a.attname col, con.confdeltype
    from pg_constraint con
    join pg_class cl on cl.oid = con.conrelid join pg_class pcl on pcl.oid = con.confrelid
    join pg_namespace n on n.oid = cl.relnamespace
    join pg_attribute a on a.attrelid = con.conrelid and a.attnum = con.conkey[1]
    where con.contype = 'f' and n.nspname = 'dw' and pcl.relname <> 'tenant' and array_length(con.conkey, 1) = 1
  loop
    if not exists (select 1 from pg_constraint where conname = r.parent || '_tenant_id_id_key') then
      execute format('alter table dw.%I add constraint %I unique (tenant_id, id)', r.parent, r.parent || '_tenant_id_id_key');
    end if;
    on_del := case r.confdeltype when 'c' then ' on delete cascade' else '' end;
    execute format('alter table dw.%I drop constraint %I', r.child, r.conname);
    execute format('alter table dw.%I add constraint %I foreign key (tenant_id, %I) references dw.%I (tenant_id, id)%s',
                   r.child, r.conname, r.col, r.parent, on_del);
  end loop;
end $$;

-- ---------------------------------------------------------------- P6: only oracle-hcm-mcp reads Oracle secrets
-- datawiz_app may see the connection's non-secret columns and may set credentials (write-only) through a function.
revoke all on dw.oracle_connection from datawiz_app;
grant select (tenant_id, pod_url, environment, auth_type, release, verified_at, updated_at) on dw.oracle_connection to datawiz_app;

create or replace function dw.set_oracle_connection(p_pod_url text, p_environment text, p_auth_type text, p_username_enc bytea, p_secret_enc bytea)
returns void language plpgsql security definer set search_path = dw, pg_temp as $$
declare t uuid := dw.current_tenant();
begin
  if t is null then raise exception 'no tenant in context'; end if;
  insert into dw.oracle_connection (tenant_id, pod_url, environment, auth_type, username_enc, secret_enc, verified_at, updated_at)
  values (t, p_pod_url, p_environment, p_auth_type, p_username_enc, p_secret_enc, null, now())
  on conflict (tenant_id) do update set pod_url = excluded.pod_url, environment = excluded.environment, auth_type = excluded.auth_type,
    username_enc = excluded.username_enc, secret_enc = excluded.secret_enc, verified_at = null, release = null, updated_at = now();
end $$;
revoke all on function dw.set_oracle_connection(text,text,text,bytea,bytea) from public;
grant execute on function dw.set_oracle_connection(text,text,text,bytea,bytea) to datawiz_app;

-- The datawiz_oracle role (created by migrate.js) is used only by oracle-hcm-mcp.
grant usage on schema dw to datawiz_oracle;
grant execute on function dw.current_tenant() to datawiz_oracle;
grant select on dw.tenant to datawiz_oracle;
grant select, update (release, verified_at) on dw.oracle_connection to datawiz_oracle;
grant select on dw.approval, dw.migration_run, dw.hdl_file, dw.object_scope to datawiz_oracle;
grant select, insert, update on dw.data_set_submission, dw.bo_status, dw.record_result to datawiz_oracle;
grant select, insert on dw.audit_log to datawiz_oracle;
grant usage on sequence dw.audit_log_id_seq to datawiz_oracle;

-- ---------------------------------------------------------------- P2: versioned data-encryption keys
create table dw.tenant_dek (
  tenant_id     uuid not null references dw.tenant(id),
  version       int not null check (version > 0),
  wrapped_dek   bytea,                     -- NULL after crypto-shred
  kek_id        text not null,
  created_at    timestamptz not null default now(),
  retired_at    timestamptz,               -- no new encryption; still decrypts
  destroyed_at  timestamptz,
  primary key (tenant_id, version)
);
insert into dw.tenant_dek (tenant_id, version, wrapped_dek, kek_id, created_at, destroyed_at)
  select tenant_id, 1, wrapped_dek, kek_id, created_at, destroyed_at from dw.tenant_key;
alter table dw.tenant_dek enable row level security;
alter table dw.tenant_dek force row level security;
create policy tenant_isolation on dw.tenant_dek using (tenant_id = dw.current_tenant()) with check (tenant_id = dw.current_tenant());
grant select on dw.tenant_dek to datawiz_app, datawiz_oracle;   -- writes only through the functions below

drop function dw.shred_current_tenant_key();
drop function dw.provision_tenant(text, text, bytea, text);
drop table dw.tenant_key;

create function dw.provision_tenant(p_slug text, p_name text, p_wrapped_dek bytea, p_kek_id text)
returns uuid language plpgsql security definer set search_path = dw, pg_temp as $$
declare v uuid;
begin
  insert into dw.tenant (slug, name) values (p_slug, p_name) returning id into v;
  insert into dw.tenant_dek (tenant_id, version, wrapped_dek, kek_id) values (v, 1, p_wrapped_dek, p_kek_id);
  insert into dw.tenant_settings (tenant_id) values (v);
  return v;
end $$;

-- New active key: the previous active one is retired (still decrypts old data). Returns the new version.
create function dw.rotate_current_tenant_dek(p_wrapped_dek bytea, p_kek_id text)
returns int language plpgsql security definer set search_path = dw, pg_temp as $$
declare t uuid := dw.current_tenant(); v int;
begin
  if t is null then raise exception 'no tenant in context'; end if;
  perform pg_advisory_xact_lock(hashtext('dek:' || t::text));
  if exists (select 1 from dw.tenant_dek where tenant_id = t and destroyed_at is not null) then raise exception 'tenant key destroyed'; end if;
  select coalesce(max(version), 0) + 1 into v from dw.tenant_dek where tenant_id = t;
  update dw.tenant_dek set retired_at = now() where tenant_id = t and retired_at is null;
  insert into dw.tenant_dek (tenant_id, version, wrapped_dek, kek_id) values (t, v, p_wrapped_dek, p_kek_id);
  return v;
end $$;

-- KEK rotation: replace the wrapping of one version (the DEK itself is unchanged).
create function dw.rewrap_current_tenant_dek(p_version int, p_wrapped_dek bytea, p_kek_id text)
returns void language plpgsql security definer set search_path = dw, pg_temp as $$
declare t uuid := dw.current_tenant();
begin
  if t is null then raise exception 'no tenant in context'; end if;
  update dw.tenant_dek set wrapped_dek = p_wrapped_dek, kek_id = p_kek_id
   where tenant_id = t and version = p_version and wrapped_dek is not null;
  if not found then raise exception 'key version % not found or destroyed', p_version; end if;
end $$;

create function dw.shred_current_tenant_key() returns void
language plpgsql security definer set search_path = dw, pg_temp as $$
declare t uuid := dw.current_tenant();
begin
  if t is null then raise exception 'no tenant in context'; end if;
  update dw.tenant_dek set wrapped_dek = null, destroyed_at = now() where tenant_id = t;
end $$;

-- ---------------------------------------------------------------- P7: tenant settings
create table dw.tenant_settings (
  tenant_id               uuid primary key references dw.tenant(id),
  allow_raw_pii_to_llm    boolean not null default false,
  allow_production_loads  boolean not null default false,
  retention_days          int not null default 30 check (retention_days between 1 and 3650),
  llm_data_region         text not null default 'any',
  updated_by              text,
  updated_at              timestamptz not null default now()
);
insert into dw.tenant_settings (tenant_id) select id from dw.tenant on conflict do nothing;
alter table dw.tenant_settings enable row level security;
alter table dw.tenant_settings force row level security;
create policy tenant_isolation on dw.tenant_settings using (tenant_id = dw.current_tenant()) with check (tenant_id = dw.current_tenant());
grant select on dw.tenant_settings to datawiz_app, datawiz_oracle;
grant update (allow_raw_pii_to_llm, allow_production_loads, retention_days, llm_data_region, updated_by, updated_at) on dw.tenant_settings to datawiz_app;

-- Every settings change lands in the audit log.
create or replace function dw.settings_audit() returns trigger language plpgsql as $$
begin
  insert into dw.audit_log (tenant_id, actor, action, target, detail)
  values (new.tenant_id, coalesce(new.updated_by, 'unknown'), 'settings.update', 'tenant_settings',
          jsonb_build_object('before', to_jsonb(old) - 'updated_at', 'after', to_jsonb(new) - 'updated_at'));
  return new;
end $$;
create trigger settings_audit after update on dw.tenant_settings for each row execute function dw.settings_audit();

-- Production loads need the tenant flag; the submit gate stays mandatory either way.
create or replace function dw.submission_requires_approval() returns trigger language plpgsql as $$
declare a dw.approval; env text; prod_ok boolean;
begin
  select * into a from dw.approval where run_id = new.run_id and gate = 'submit' order by created_at desc, id desc limit 1;
  if a.id is null or a.id <> new.approval_id or a.decision <> 'approved' then
    raise exception 'submit gate not approved for run %', new.run_id using errcode = 'P0001';
  end if;
  if a.artifact_sha256 is distinct from new.zip_sha256 then
    raise exception 'approved zip hash does not match submission' using errcode = 'P0001';
  end if;
  select environment into env from dw.oracle_connection where tenant_id = new.tenant_id;
  select allow_production_loads into prod_ok from dw.tenant_settings where tenant_id = new.tenant_id;
  if env = 'production' and not coalesce(prod_ok, false) then
    raise exception 'production loads are disabled for this tenant' using errcode = 'P0001';
  end if;
  return new;
end $$;

revoke all on function dw.provision_tenant(text,text,bytea,text), dw.rotate_current_tenant_dek(bytea,text),
  dw.rewrap_current_tenant_dek(int,bytea,text), dw.shred_current_tenant_key() from public;
grant execute on function dw.provision_tenant(text,text,bytea,text), dw.rotate_current_tenant_dek(bytea,text),
  dw.rewrap_current_tenant_dek(int,bytea,text), dw.shred_current_tenant_key() to datawiz_app;
