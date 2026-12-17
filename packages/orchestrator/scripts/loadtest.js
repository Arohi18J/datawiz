#!/usr/bin/env node
// Load test against a local API and database (no real Oracle, no Claude calls):
//   node packages/orchestrator/scripts/loadtest.js [runs=6] [readers=40]
// Starts N runs at once (read files, discover, stop at scope), approves each scope, verifies them all in parallel,
// then sends a burst of screen reads and duplicate "continue" calls to check latency and the run lease.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { TenantStore } from '@datawiz/core';
import { buildLegacyFolder } from '../../files-mcp/test/fixtures.js';
import { addUser, createSession, createApi, listen, contextFactory } from '../src/index.js';

const RUNS = Number(process.argv[2] || 6), READERS = Number(process.argv[3] || 40);
const root = process.env.DATAWIZ_DATA_ROOT;
if (!root) { console.error('DATAWIZ_DATA_ROOT must be set (it is in .env.local)'); process.exit(2); }
const key = randomBytes(32).toString('hex');
const store = new TenantStore();
const tenant = await store.provisionTenant(`load-${randomBytes(3).toString('hex')}`, 'Load test');
mkdirSync(join(root, tenant), { recursive: true });
await buildLegacyFolder(join(root, tenant, 'legacy'));
const tok = {};
for (const role of ['consultant', 'approver', 'viewer']) tok[role] = await createSession(store, tenant, (await addUser(store, tenant, { email: `${role}@load.test`, display_name: role, role })).id, key);
// The Oracle tools are never reached in this test (it stops before the submit gate).
const ctx = contextFactory({ store, dataRoot: root, oracleFor: () => ({ call: async () => { throw new Error('not used'); }, close: async () => {} }),
  copilotClient: { beta: { messages: { create: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }) } } } });
const server = await listen(createApi({ store, sessionKey: key, contextFor: ctx.contextFor }));
const base = `http://127.0.0.1:${server.address().port}`;

const times = {};
async function call(label, who, method, path, body) {
  const t0 = performance.now();
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${tok[who]}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  (times[label] ||= []).push(performance.now() - t0);
  return { status: r.status, body: j };
}
const pct = (a, p) => a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))];

try {
  const t0 = performance.now();
  const started = await Promise.all(Array.from({ length: RUNS }, (_, i) => call('start run (read + discover)', 'consultant', 'POST', '/api/runs', { name: `Load ${i + 1}`, source_folder: 'legacy' })));
  const bad = started.filter(r => r.status !== 200 || r.body.waiting_for !== 'scope');
  if (bad.length) throw new Error(`start failed: ${JSON.stringify(bad[0])}`);
  const ids = started.map(r => r.body.run_id);
  await Promise.all(ids.map(id => call('approve scope', 'approver', 'POST', `/api/runs/${id}/approvals`, { gate: 'scope' })));
  const verified = await Promise.all(ids.map(id => call('continue (verify)', 'consultant', 'POST', `/api/runs/${id}/continue`)));
  if (verified.some(r => r.body.waiting_for !== 'fixes')) throw new Error('verify did not reach the fix stage');
  // Burst: many screen reads plus two "continue" calls per run at the same moment.
  const burst = await Promise.all([
    ...Array.from({ length: READERS }, (_, i) => call('view (read-only screen)', 'viewer', 'GET', `/api/runs/${ids[i % ids.length]}/view`)),
    ...ids.flatMap(id => [call('continue burst', 'consultant', 'POST', `/api/runs/${id}/continue`), call('continue burst', 'consultant', 'POST', `/api/runs/${id}/continue`)])
  ]);
  const statuses = burst.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {});
  const leases = await store.withTenant(tenant, async t => (await t.query('select count(*)::int n from dw.run_lease')).rows[0].n);
  console.log(`\n${RUNS} runs, ${READERS} parallel screen reads; total ${(performance.now() - t0) / 1000 | 0}s`);
  console.log('step'.padEnd(30), 'n'.padStart(4), 'p50 ms'.padStart(9), 'p95 ms'.padStart(9), 'max ms'.padStart(9));
  for (const [k, a] of Object.entries(times)) console.log(k.padEnd(30), String(a.length).padStart(4), String(pct(a, 0.5) | 0).padStart(9), String(pct(a, 0.95) | 0).padStart(9), String(Math.max(...a) | 0).padStart(9));
  console.log(`burst statuses: ${JSON.stringify(statuses)} (409 = the run lease turned away a duplicate continue); leases left: ${leases}`);
  if (statuses[500]) process.exitCode = 1;
} finally { server.close(); await ctx.close(); await store.close(); }
