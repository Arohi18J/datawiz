#!/usr/bin/env node
// `npm run bootstrap`: first step on a new computer. Writes .env.local with settings for this computer and new random
// passwords and keys made here (they never travel with the project). Refuses to overwrite an existing .env.local.
//
//   npm run bootstrap                          local database cluster managed by DataWiz (npm run db:init creates it)
//   npm run bootstrap -- --external            a Postgres 16 + pgvector server you already run (give its superuser below)
//   options: --port 5433  --pg-bin <folder with pg_ctl>  --pg-data <cluster folder>  --data-root <folder for uploaded files>
//            --superuser <name> --superuser-password <pw>   (with --external: an existing superuser of that server)
import { existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, '.env.local');
if (existsSync(target)) { console.log('.env.local already exists; nothing changed. Delete it first to make a new one.'); process.exit(0); }

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : dflt; };
const external = args.includes('--external');
const secret = (n = 24) => randomBytes(n).toString('base64url');

// Where pg_ctl is: the folder given, else the one on PATH (conda, Homebrew, apt and the EDB installer all put it there).
function findPgBin() {
  const given = opt('pg-bin', process.env.PG_BIN);
  if (given) return given;
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['pg_ctl'], { encoding: 'utf8' });
  const first = r.status === 0 ? r.stdout.split(/\r?\n/).find(Boolean) : null;
  return first ? dirname(first.trim()) : '';
}

const pgBin = external ? '' : findPgBin();
const home = homedir();
const env = {
  PG_HOST: opt('host', '127.0.0.1'),
  PG_PORT: opt('port', '5433'),
  PG_DATABASE: 'datawiz',
  // The database owner. With a local cluster DataWiz creates it (npm run db:init); with --external give an existing superuser.
  PG_SUPERUSER: opt('superuser', external ? 'postgres' : 'dw_owner'),
  PG_SUPERUSER_PASSWORD: opt('superuser-password', external ? '' : secret()),
  // The migrations grant to these two role names, so keep them as they are.
  PG_APP_USER: 'datawiz_app', PG_APP_PASSWORD: secret(),
  PG_ORACLE_USER: 'datawiz_oracle', PG_ORACLE_PASSWORD: secret(),
  PG_BIN: pgBin,
  PG_DATA: external ? '' : opt('pg-data', join(home, 'datawiz-pgdata')),
  DATAWIZ_DATA_ROOT: opt('data-root', join(home, 'datawiz-data')),
  // Encrypts each organisation's data keys (and so its Oracle credentials). Keep it safe: without it nothing can be decrypted.
  DATAWIZ_DEV_KEK: randomBytes(32).toString('hex'),
  DATAWIZ_SESSION_KEY: randomBytes(32).toString('hex')
};
if (external && !env.PG_SUPERUSER_PASSWORD) { console.error('With --external, give the server\'s superuser password: --superuser-password <pw> (and --superuser <name> if it is not postgres).'); process.exit(2); }

const text = `# DataWiz settings for this computer. Made by npm run bootstrap. Never share or commit this file.
# Database
PG_HOST=${env.PG_HOST}
PG_PORT=${env.PG_PORT}
PG_DATABASE=${env.PG_DATABASE}
PG_SUPERUSER=${env.PG_SUPERUSER}
PG_SUPERUSER_PASSWORD=${env.PG_SUPERUSER_PASSWORD}
PG_APP_USER=${env.PG_APP_USER}
PG_APP_PASSWORD=${env.PG_APP_PASSWORD}
PG_ORACLE_USER=${env.PG_ORACLE_USER}
PG_ORACLE_PASSWORD=${env.PG_ORACLE_PASSWORD}
# Local cluster managed by DataWiz (both empty: you run Postgres yourself)
PG_BIN=${env.PG_BIN}
PG_DATA=${env.PG_DATA}

# Uploaded files and work copies, one folder per organisation
DATAWIZ_DATA_ROOT=${env.DATAWIZ_DATA_ROOT}
# Key that protects every organisation's data keys and Oracle credentials (64 hex). Back it up with the database.
DATAWIZ_DEV_KEK=${env.DATAWIZ_DEV_KEK}
# Signs web session tokens
DATAWIZ_SESSION_KEY=${env.DATAWIZ_SESSION_KEY}

# Optional
# DATAWIZ_API_PORT=8787
# Oracle pods on a domain other than *.oraclecloud.com, comma separated
# DATAWIZ_ORACLE_HOSTS=
# One-click sign-in on this computer only: npm run setup prints the line to add here. Never on a shared server.
# DATAWIZ_LOCAL_SIGNIN=
# The copilot chat uses Claude (claude-opus-5-5). Sign in with: ant auth login   (or set ANTHROPIC_API_KEY=...)
# Embeddings: offline hashing by default; for voyage-3 set DATAWIZ_EMBEDDINGS=voyage and VOYAGE_API_KEY=...
`;
writeFileSync(target, text, { mode: 0o600 });
mkdirSync(env.DATAWIZ_DATA_ROOT, { recursive: true });
console.log(`Wrote .env.local (new passwords and keys for this computer).`);
console.log(`Uploaded files will go to ${env.DATAWIZ_DATA_ROOT}.`);
if (external) console.log('Next: npm run db:migrate, then npm run setup.');
else if (!pgBin) console.log('pg_ctl was not found on PATH. Install Postgres 16 with pgvector (see SETUP.md), then set PG_BIN in .env.local to the folder holding pg_ctl, and run npm run db:init.');
else console.log(`Found Postgres in ${pgBin}. Next: npm run db:init, npm run db:migrate, npm run setup.`);
