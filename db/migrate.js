// Applies db/migrations/*.sql in order, once each. Runs as the owner role from .env.local.
import '../packages/core/src/env.js';
import pg from 'pg';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const e = process.env;
const base = { host: e.PG_HOST, port: +e.PG_PORT, user: e.PG_SUPERUSER, password: e.PG_SUPERUSER_PASSWORD };
const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

async function main() {
  const admin = new pg.Client({ ...base, database: 'postgres' });
  await admin.connect();
  const db = await admin.query('select 1 from pg_database where datname = $1', [e.PG_DATABASE]);
  if (!db.rowCount) await admin.query(`create database ${pg.escapeIdentifier(e.PG_DATABASE)} encoding 'UTF8'`);
  // Login roles: the app (everything but Oracle secrets) and oracle-hcm-mcp (Oracle secrets and load results).
  for (const [user, pass] of [[e.PG_APP_USER, e.PG_APP_PASSWORD], [e.PG_ORACLE_USER, e.PG_ORACLE_PASSWORD]]) {
    if (!user || !pass) throw new Error('PG_APP_USER/PASSWORD and PG_ORACLE_USER/PASSWORD must be set in .env.local');
    const role = await admin.query('select 1 from pg_roles where rolname = $1', [user]);
    const verb = role.rowCount ? 'alter' : 'create';
    await admin.query(`${verb} role ${pg.escapeIdentifier(user)} login nosuperuser nobypassrls nocreatedb nocreaterole password ${pg.escapeLiteral(pass)}`);
  }
  await admin.end();

  const c = new pg.Client({ ...base, database: e.PG_DATABASE });
  await c.connect();
  await c.query('create schema if not exists meta; create table if not exists meta.migration (name text primary key, applied_at timestamptz not null default now())');
  const done = new Set((await c.query('select name from meta.migration')).rows.map(r => r.name));
  for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    await c.query('begin');
    try {
      await c.query(readFileSync(join(dir, f), 'utf8'));
      await c.query('insert into meta.migration (name) values ($1)', [f]);
      await c.query('commit');
      console.log('applied', f);
    } catch (err) { await c.query('rollback'); throw new Error(`${f}: ${err.message}`); }
  }
  await c.end();
  console.log('migrations up to date');
}
main().catch(err => { console.error(err.message); process.exit(1); });
