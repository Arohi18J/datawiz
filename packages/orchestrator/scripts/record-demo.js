#!/usr/bin/env node
// Records a walkthrough of the web app on fictional data, for the offline demo (docs/demo/build.py turns it into a page).
// Like demo.js: a fresh demo tenant, the sample legacy folder, a mock Oracle pod (no real Oracle is contacted) and no model calls.
// One demo admin signs in with the one-click button; four-eyes is off so one person can walk every gate.
// Usage: node packages/orchestrator/scripts/record-demo.js <out.json> [port] [only-file]   then click through http://127.0.0.1:<port>
// only-file (for example employees.csv) keeps just that sample file, for a simpler one-object demo.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { TenantStore } from '@datawiz/core';
import { buildLegacyFolder } from '../../files-mcp/test/fixtures.js';
import { startMockOracle } from '../../oracle-hcm-mcp/src/mock.js';
import { addUser, createApi, listen, contextFactory } from '../src/index.js';
import { linkProjects } from '../src/access.js';

const [out, portArg, only] = process.argv.slice(2);
if (!out) { console.error('usage: record-demo.js <out.json> [port]'); process.exit(2); }
const root = join(out, '..', 'data');
process.env.DATAWIZ_DATA_ROOT = root; // the Oracle part reads the zip from here too
const store = new TenantStore();
const tenant = await store.provisionTenant(`demo-${randomBytes(3).toString('hex')}`, 'Brightline (demo)');
mkdirSync(join(root, tenant), { recursive: true });
await buildLegacyFolder(join(root, tenant, 'legacy'));
if (only) {
  const files = readdirSync(join(root, tenant, 'legacy'));
  if (!files.includes(only)) { console.error(`no sample file ${only}; choose one of ${files.join(', ')}`); process.exit(2); }
  for (const f of files) if (f !== only) rmSync(join(root, tenant, 'legacy', f), { recursive: true, force: true });
}
const mockSecret = randomBytes(12).toString('hex');
const mock = await startMockOracle({ username: 'svc_hdl', password: mockSecret, stepsPerPhase: 2, failKeys: { Worker: { E1001: 'Person number E1001 already exists for another person.' } } });
process.env.DATAWIZ_ORACLE_MOCK_URL = mock.url;
await store.setOracleConnection(tenant, { podUrl: 'https://brightline-test.mock.invalid', environment: 'test', username: 'svc_hdl', secret: mockSecret });
await store.withTenant(tenant, tx => tx.query('update dw.tenant_settings set require_four_eyes = false'));
const admin = await addUser(store, tenant, { email: 'admin@demo.test', display_name: 'Meera (demo admin)', role: 'admin' });
// A second project (another client, its own TEST pod), linked so the project switcher has somewhere to go.
const other = await store.provisionTenant(`demo-${randomBytes(3).toString('hex')}`, 'Northwind (demo)');
await store.setOracleConnection(other, { podUrl: 'https://northwind-test.mock.invalid', environment: 'test', username: 'svc_hdl', secret: mockSecret });
await addUser(store, other, { email: 'admin@demo.test', display_name: 'Meera (demo admin)', role: 'admin' });
await linkProjects(store, tenant, other, 'demo');
const noModel = { beta: { messages: { create: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'The copilot is not part of the offline demo.' }] }) } } };
const ctx = contextFactory({ store, dataRoot: root, copilotClient: noModel });
const api = createApi({ store, sessionKey: randomBytes(32).toString('hex'), contextFor: ctx.contextFor, log: e => console.error(e),
  localSignIn: { tenant_id: tenant, user_id: admin.id } });

// Every API exchange in order. A change (anything but GET) moves the state on, so the page can replay what each GET saw at each point.
const log = [];
let state = 0;
const save = () => writeFileSync(out, JSON.stringify({ tenant, recorded_at: new Date().toISOString(), log }, null, 0));
const handler = async (req, res) => {
  const url = new URL(req.url, 'http://local');
  if (!url.pathname.startsWith('/api/')) return api(req, res);
  const chunks = [];
  const end = res.end.bind(res);
  res.end = (data, ...rest) => {
    if (data) chunks.push(Buffer.from(data));
    const body = Buffer.concat(chunks).toString('utf8');
    let reqBody = null;
    try { reqBody = req._dwBody ? JSON.parse(req._dwBody) : null; } catch { /* not JSON */ }
    const mut = req.method !== 'GET';
    if (mut && res.statusCode < 400) state += 1;
    // Session tokens never go in the recording.
    const keep = url.pathname === '/api/session/local' && req.method === 'POST' ? '{"token":"demo","name":"Meera (demo admin)","expires_in_hours":12}' : body;
    log.push({ state: mut ? state : state, method: req.method, path: url.pathname + url.search, req: url.pathname === '/api/session/local' ? null : reqBody, status: res.statusCode, body: keep });
    save();
    return end(data, ...rest);
  };
  // Read the request body first, keep a copy for the log, then hand the same bytes to the API.
  if (req.method !== 'GET') {
    const parts = [];
    for await (const c of req) parts.push(c);
    const buf = Buffer.concat(parts);
    req._dwBody = buf.toString('utf8');
    req[Symbol.asyncIterator] = async function* () { if (buf.length) yield buf; };
  }
  return api(req, res);
};
const port = Number(portArg || 8790);
await listen(handler, port);
save();
console.log(`Recording on http://127.0.0.1:${port} (demo tenant ${tenant}); writing ${out}. Ctrl+C when done.`);
