// init/start/stop/status for the local Postgres cluster DataWiz manages (binaries in PG_BIN or on PATH, cluster in PG_DATA).
// With PG_DATA empty you run Postgres yourself: start and status only check that it answers.
import '../packages/core/src/env.js';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, writeFileSync, appendFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';

const { PG_BIN, PG_DATA, PG_HOST = '127.0.0.1', PG_PORT = '5433', PG_SUPERUSER, PG_SUPERUSER_PASSWORD } = process.env;
const cmd = process.argv[2] || 'status';
const bin = n => (PG_BIN ? join(PG_BIN, process.platform === 'win32' ? `${n}.exe` : n) : n);
// Does something accept connections on the port? (No Postgres client needed for this.)
const answers = () => new Promise(res => { const s = net.connect({ host: PG_HOST, port: +PG_PORT }); s.setTimeout(1500); s.once('connect', () => { s.destroy(); res(true); }); s.once('error', () => res(false)); s.once('timeout', () => { s.destroy(); res(false); }); });
const ready = async () => (PG_DATA ? spawnSync(bin('pg_isready'), ['-h', PG_HOST, '-p', PG_PORT]).status === 0 : answers());

if (cmd === 'init') {
  if (!PG_DATA) { console.log('PG_DATA is empty: you run Postgres yourself, so there is nothing to create. Next: npm run db:migrate'); process.exit(0); }
  if (existsSync(join(PG_DATA, 'PG_VERSION'))) { console.log('the database cluster already exists in', PG_DATA); process.exit(0); }
  if (!PG_SUPERUSER || !PG_SUPERUSER_PASSWORD) { console.error('PG_SUPERUSER and PG_SUPERUSER_PASSWORD must be set in .env.local (npm run bootstrap writes them)'); process.exit(2); }
  const tmp = mkdtempSync(join(tmpdir(), 'dw-pg-')), pw = join(tmp, 'pw');
  writeFileSync(pw, PG_SUPERUSER_PASSWORD, { mode: 0o600 });
  const r = spawnSync(bin('initdb'), ['-D', PG_DATA, '-U', PG_SUPERUSER, `--pwfile=${pw}`, '--auth=scram-sha-256', '-E', 'UTF8', '--no-locale'], { stdio: 'inherit' });
  rmSync(tmp, { recursive: true, force: true });
  if (r.error) { console.error(`could not run initdb (${r.error.code}). Install Postgres 16 with pgvector and set PG_BIN in .env.local to the folder holding initdb and pg_ctl.`); process.exit(1); }
  if (r.status !== 0) process.exit(r.status ?? 1);
  // Only this computer, on DataWiz's own port, so it never clashes with another Postgres.
  appendFileSync(join(PG_DATA, 'postgresql.conf'), `\n# DataWiz\nport = ${PG_PORT}\nlisten_addresses = '${PG_HOST}'\n`);
  console.log(`created the database cluster in ${PG_DATA} (port ${PG_PORT}). Next: npm run db:start (npm start also starts it), then npm run db:migrate`);
} else if (cmd === 'start') {
  if (await ready()) { console.log('postgres is already up on', `${PG_HOST}:${PG_PORT}`); process.exit(0); }
  if (!PG_DATA) { console.error(`nothing answers on ${PG_HOST}:${PG_PORT}. Start your Postgres server (or set PG_BIN and PG_DATA in .env.local so DataWiz runs its own).`); process.exit(1); }
  if (!existsSync(join(PG_DATA, 'PG_VERSION'))) { console.error(`no database cluster in ${PG_DATA} yet: run npm run db:init first`); process.exit(1); }
  // Detached so the server outlives this script.
  const child = spawn(bin('pg_ctl'), ['-D', PG_DATA, '-l', join(PG_DATA, 'server.log'), '-w', 'start'], { detached: true, stdio: 'ignore' });
  child.on('error', e => { console.error(`could not run pg_ctl (${e.code}); set PG_BIN in .env.local`); process.exit(1); });
  child.unref();
  // Up to 3 minutes: after an unclean shutdown (a restart) crash recovery takes a while before connections are accepted.
  for (let i = 0; i < 360; i++) {
    if (await ready()) { console.log('postgres is up on', `${PG_HOST}:${PG_PORT}`); process.exit(0); }
    await new Promise(r => setTimeout(r, 500));
  }
  console.error('postgres did not start within 3 minutes; see', join(PG_DATA, 'server.log')); process.exit(1);
} else if (cmd === 'stop') {
  if (!PG_DATA) { console.log('you run Postgres yourself; stop it the way you started it'); process.exit(0); }
  process.exit(spawnSync(bin('pg_ctl'), ['-D', PG_DATA, '-m', 'fast', 'stop'], { stdio: 'inherit' }).status ?? 1);
} else {
  const up = await ready();
  console.log(up ? `postgres is up on ${PG_HOST}:${PG_PORT}` : `postgres is not answering on ${PG_HOST}:${PG_PORT}`);
  process.exit(up ? 0 : 1);
}
