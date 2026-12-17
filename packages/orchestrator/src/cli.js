#!/usr/bin/env node
// Local administration: add a person to a tenant, or issue a session token for one (development sign-in until SSO).
//   node src/cli.js add-user <tenant-uuid> <email> <display name> <role>
//   node src/cli.js token <tenant-uuid> <user-uuid> [--days N]  (a new session: 8 hours, or N days, 1-30)
//   node src/cli.js revoke <tenant-uuid> <user-uuid> [--disable]  (end every session of a person)
//   node src/cli.js setup                                   (first run: organisation + you as admin + a sign-in token)
//   node src/cli.js four-eyes <tenant> on|off                (audited)
//   node src/cli.js run <list|start|show|continue|fixes|approve|...> <tenant> <user> ...  (work a run without the browser; see runcli.js)
//   node src/cli.js tenant <slug> <display name>             (create an organisation; prints its id)
//   node src/cli.js oracle-connect <tenant-uuid> <pod-url> <test|production>
//        asks for the integration user's name and password (typing hidden) and stores them encrypted with the tenant key.
//        Nothing is printed back. Run it yourself in a terminal; never paste the password into a chat or a file.
//   node src/cli.js oracle-test <tenant-uuid>   (one read-only call to the pod, from the oracle-hcm-mcp process)
import { TenantStore, Sandbox, audit } from '@datawiz/core';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { addUser, createSession, revokeUser } from './access.js';
import { resolveBase } from '../../oracle-hcm-mcp/src/client.js';
import { oracleToolsetStdio } from './toolsets.js';

/** Read a line from the terminal without showing it. When input is piped (a password manager), read one line from stdin. */
function ask(question, { hidden = false } = {}) {
  ask.buf ??= '';
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    process.stderr.write(question);
    if (!input.isTTY) {
      // Piped: lines are shared between prompts, since one chunk may hold several.
      const take = () => { const i = ask.buf.indexOf('\n'); if (i < 0) return false; const line = ask.buf.slice(0, i).replace(/\r$/, ''); ask.buf = ask.buf.slice(i + 1); process.stderr.write('\n'); resolve(line); return true; };
      if (take()) return;
      const onData = d => { ask.buf += d; if (take()) { input.off('data', onData); input.off('end', onEnd); input.pause(); } };
      const onEnd = () => { input.off('data', onData); const line = ask.buf.replace(/\r$/, ''); ask.buf = ''; process.stderr.write('\n'); resolve(line); };
      input.setEncoding('utf8'); input.on('data', onData); input.once('end', onEnd); input.resume();
      return;
    }
    let v = '';
    input.setRawMode(true); input.setEncoding('utf8'); input.resume();
    const onKey = k => {
      for (const ch of k) {
        if (ch === '\u0003') { input.setRawMode(false); process.stderr.write('\n'); return reject(new Error('cancelled')); }
        if (ch === '\r' || ch === '\n') { input.setRawMode(false); input.off('data', onKey); input.pause(); process.stderr.write('\n'); return resolve(v); }
        if (ch === '\u007f' || ch === '\b') { if (v) { v = v.slice(0, -1); if (!hidden) process.stderr.write('\b \b'); } continue; }
        v += ch; if (!hidden) process.stderr.write(ch);
      }
    };
    input.on('data', onKey);
  });
}

const [cmd, ...a] = process.argv.slice(2);
if (cmd === 'add-user') {
  const store = new TenantStore();
  try { console.log(JSON.stringify(await addUser(store, a[0], { email: a[1], display_name: a[2], role: a[3] }))); } finally { await store.close(); }
} else if (cmd === 'token') {
  const store = new TenantStore();
  // Optional --days N (1-30) for a longer sign-in on a person's own computer; default 8 hours. Revocable any time.
  const di = a.indexOf('--days'), days = di >= 0 ? Number(a[di + 1]) : 0;
  if (di >= 0 && !(Number.isInteger(days) && days >= 1 && days <= 30)) { console.error('--days must be a whole number from 1 to 30'); process.exit(2); }
  try { console.log(await createSession(store, a[0], a[1], process.env.DATAWIZ_SESSION_KEY, days ? days * 86400 : undefined)); } finally { await store.close(); }
} else if (cmd === 'revoke') {
  const store = new TenantStore();
  // Local administration acts as an admin of that tenant; the audit names it.
  try { console.log(JSON.stringify(await revokeUser(store, { id: 'cli', role: 'admin', tenant_id: a[0] }, a[1], { disable: a[2] === '--disable' }))); } finally { await store.close(); }
} else if (cmd === 'setup') {
  // First run: your organisation and you as its admin, then sign in to the web app and do the rest there.
  if (!process.env.DATAWIZ_SESSION_KEY || process.env.DATAWIZ_SESSION_KEY.length < 32) { console.error('DATAWIZ_SESSION_KEY is missing from .env.local'); process.exit(2); }
  const org = (await ask('Organisation name: ')).trim();
  const name = (await ask('Your name: ')).trim();
  const email = (await ask('Your work email: ')).trim();
  if (!org || !name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { console.error('organisation, name and a valid email are needed'); process.exit(2); }
  const store = new TenantStore();
  try {
    const slug = `${org.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'org'}-${Date.now().toString(36).slice(-4)}`;
    const tenant = await store.provisionTenant(slug, org);
    const me = await addUser(store, tenant, { email, display_name: name, role: 'admin' });
    const token = await createSession(store, tenant, me.id, process.env.DATAWIZ_SESSION_KEY);
    const legacy = join(new Sandbox(tenant).root, 'legacy'); mkdirSync(legacy, { recursive: true });
    const port = process.env.DATAWIZ_API_PORT || 8787;
    console.log(`\nDone. Organisation id: ${tenant}\n\n1. Start DataWiz:   npm start\n2. Open:             http://127.0.0.1:${port}\n3. Paste this sign-in token (valid 8 hours; keep it private):\n\n${token}\n\n` +
      `Put your legacy files in: ${legacy}\n` +
      'Then open Settings to connect Oracle (enter the integration user and password there) and add your colleagues.\n' +
      `For a new token later: npm run dw -- token ${tenant} ${me.id}\n` +
      `For one-click sign-in on this computer only, add this line to .env.local and restart: DATAWIZ_LOCAL_SIGNIN=${tenant}:${me.id}`);
  } finally { await store.close(); }
} else if (cmd === 'run') {
  await (await import('./runcli.js')).main(a);
} else if (cmd === 'four-eyes') {
  // four-eyes <tenant> on|off: whether the person who chose fixes or edited mappings may also approve them. Audited.
  const [tenant, mode] = a;
  if (!/^[0-9a-f-]{36}$/i.test(tenant || '') || !['on', 'off'].includes(mode)) { console.error('usage: four-eyes <tenant> on|off'); process.exit(2); }
  const store = new TenantStore();
  try {
    await store.withTenant(tenant, async tx => {
      const r = await tx.query('update dw.tenant_settings set require_four_eyes = $1, updated_by = $2, updated_at = now() returning require_four_eyes', [mode === 'on', 'cli']);
      if (!r.rowCount) throw new Error('no settings row for this tenant');
      await audit(tx, 'cli', 'settings.four_eyes', tenant, { require_four_eyes: mode === 'on' });
    });
    console.log(mode === 'on' ? 'Four-eyes rule is ON: a different approver must approve fixes, mappings and submit.'
      : 'Four-eyes rule is OFF: one person may choose and approve. Turn it back on before production loads (four-eyes <tenant> on).');
  } finally { await store.close(); }
} else if (cmd === 'tenant') {
  const store = new TenantStore();
  try { console.log(await store.provisionTenant(a[0], a[1] || a[0])); } finally { await store.close(); }
} else if (cmd === 'oracle-connect') {
  const [tenant, podUrl, environment = 'test'] = a;
  if (!['test', 'production'].includes(environment)) { console.error('environment must be test or production'); process.exit(2); }
  // https and an Oracle Cloud host, checked before anything is typed.
  try { resolveBase(podUrl, process.env, environment); } catch (err) { console.error(err.message); process.exit(2); }
  const username = (await ask('Integration user name: ')).trim();
  const secret = await ask('Password (not shown): ', { hidden: true });
  if (!username || !secret) { console.error('user name and password are both required'); process.exit(2); }
  const store = new TenantStore();
  try {
    await store.setOracleConnection(tenant, { podUrl, environment, username, secret });
    await store.withTenant(tenant, tx => audit(tx, 'cli', 'oracle.connection_set', new URL(podUrl).hostname, { environment }));
    console.log(`Stored the connection for ${new URL(podUrl).hostname} (${environment}), encrypted with the tenant key. Next: oracle-test ${tenant}`);
  } finally { await store.close(); }
} else if (cmd === 'oracle-test') {
  // The check runs inside oracle-hcm-mcp, the only process that can read the credentials.
  const o = await oracleToolsetStdio(a[0], process.env);
  try { console.log(JSON.stringify(await o.call('test_connection', {}))); }
  catch (err) { console.error(`Connection failed: ${err.message}`); process.exitCode = 1; }
  finally { await o.close(); }
} else { console.error('usage: add-user <tenant> <email> <name> <role> | token <tenant> <user> | revoke <tenant> <user> [--disable] | tenant <slug> <name> | oracle-connect <tenant> <pod-url> <test|production> | oracle-test <tenant>'); process.exit(2); }
