-- P8 hardening: revocable sessions, a per-run lease shared by every API instance, the four-eyes rule on approvals,
-- a frozen scope once approved, and copilot usage counters for rate limits.

-- ---------------------------------------------------------------- sessions
-- A token names a session row; signing out or an admin revoking it ends the session before the token expires.
alter table dw.app_user add column if not exists disabled_at timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'app_user_tenant_id_id_key') then
    alter table dw.app_user add constraint app_user_tenant_id_id_key unique (tenant_id, id);
  end if;
end $$;
create table if not exists dw.app_session (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references dw.tenant(id),
  user_id     uuid not null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  revoked_at  timestamptz,
  revoked_by  text,
  foreign key (tenant_id, user_id) references dw.app_user (tenant_id, id) on delete cascade
);
create index if not exists app_session_user on dw.app_session (tenant_id, user_id) where revoked_at is null;

-- ---------------------------------------------------------------- run lease
-- One action per run at a time across all API instances. A holder renews the lease while it works; a crashed holder's
-- lease simply expires.
create table if not exists dw.run_lease (
  run_id       uuid primary key,
  tenant_id    uuid not null,
  holder       text not null,
  acquired_at  timestamptz not null default clock_timestamp(),
  expires_at   timestamptz not null,
  foreign key (tenant_id, run_id) references dw.migration_run (tenant_id, id) on delete cascade
);

-- ---------------------------------------------------------------- copilot usage
create table if not exists dw.copilot_usage (
  tenant_id  uuid not null references dw.tenant(id),
  user_id    uuid not null,
  hour       timestamptz not null,
  messages   int not null default 0,
  primary key (tenant_id, user_id, hour)
);

do $$
declare t text;
begin
  foreach t in array array['app_session','run_lease','copilot_usage'] loop
    execute format('alter table dw.%I enable row level security', t);
    execute format('alter table dw.%I force row level security', t);
    execute format('drop policy if exists tenant_isolation on dw.%I', t);
    execute format('create policy tenant_isolation on dw.%I using (tenant_id = dw.current_tenant()) with check (tenant_id = dw.current_tenant())', t);
  end loop;
end $$;
grant select, insert, update on dw.app_session to datawiz_app;
grant select, insert, update, delete on dw.run_lease to datawiz_app;
grant select, insert, update on dw.copilot_usage to datawiz_app;
grant update (disabled_at) on dw.app_user to datawiz_app;

-- ---------------------------------------------------------------- four-eyes rule
-- The person who chose the fixes cannot approve the fixes; whoever edited the mapping (directly or through the copilot)
-- cannot approve the mapping; neither may approve the submit. On by default; a tenant may turn it off (audited).
alter table dw.tenant_settings add column if not exists require_four_eyes boolean not null default true;

create or replace function dw.four_eyes_check() returns trigger language plpgsql as $$
declare need boolean; acts text[];
begin
  if new.decision <> 'approved' or new.gate not in ('fixes', 'mapping', 'submit') then return new; end if;
  select coalesce((select s.require_four_eyes from dw.tenant_settings s where s.tenant_id = new.tenant_id), true) into need;
  if not need then return new; end if;
  acts := case new.gate when 'fixes' then array['fixes.chosen'] when 'mapping' then array['mapping.edited'] else array['fixes.chosen', 'mapping.edited'] end;
  if exists (select 1 from dw.audit_log l where l.target = new.run_id::text
      and ((l.action = any(acts) and l.actor = new.decided_by)
        or (new.gate <> 'fixes' and l.action = 'tool.save_mappings' and l.actor = 'copilot for ' || new.decided_by))) then
    raise exception 'four-eyes rule: the person who made these changes cannot approve them; ask another approver' using errcode = 'check_violation';
  end if;
  return new;
end $$;
drop trigger if exists four_eyes_check on dw.approval;
create trigger four_eyes_check before insert on dw.approval for each row execute function dw.four_eyes_check();

-- ---------------------------------------------------------------- scope frozen once approved
create or replace function dw.scope_frozen() returns trigger language plpgsql as $$
declare v_run uuid := coalesce(new.run_id, old.run_id); v_dec text;
begin
  select decision into v_dec from dw.approval where run_id = v_run and gate = 'scope' order by created_at desc, id desc limit 1;
  if v_dec = 'approved' then
    raise exception 'the scope is approved; an approver must go back to the scope stage before it changes' using errcode = 'check_violation';
  end if;
  return coalesce(new, old);
end $$;
drop trigger if exists scope_frozen on dw.object_scope;
create trigger scope_frozen before insert or update or delete on dw.object_scope for each row execute function dw.scope_frozen();
