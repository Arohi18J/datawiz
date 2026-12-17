#!/usr/bin/env node
// Local demo: a fresh demo tenant with the sample legacy folder, a mock Oracle pod (no real Oracle is contacted),
// a consultant and an approver, and the web app on http://127.0.0.1:8787. Session tokens are printed to the console.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { TenantStore } from '@datawiz/core';
import { buildLegacyFolder } from '../../files-mcp/test/fixtures.js';
import { startMockOracle } from '../../oracle-hcm-mcp/src/mock.js';
import { addUser, createSession, createApi, listen, contextFactory } from '../src/index.js';

const root = process.env.DATAWIZ_DATA_ROOT;
if (!root) { console.error('DATAWIZ_DATA_ROOT must be set (it is in .env.local)'); process.exit(2); }
const key = randomBytes(32).toString('hex'); // demo-only session key, new on every start
const store = new TenantStore();
const tenant = await store.provisionTenant(`demo-${randomBytes(3).toString('hex')}`, 'Brightline (demo)');
mkdirSync(join(root, tenant), { recursive: true });
await buildLegacyFolder(join(root, tenant, 'legacy'));
const mockSecret = randomBytes(12).toString('hex');
const mock = await startMockOracle({ username: 'svc_hdl', password: mockSecret, stepsPerPhase: 2, failKeys: { Worker: { E1001: 'Person number E1001 already exists for another person.' } } });
process.env.DATAWIZ_ORACLE_MOCK_URL = mock.url;
await store.setOracleConnection(tenant, { podUrl: 'https://brightline-test.mock.invalid', environment: 'test', username: 'svc_hdl', secret: mockSecret });
const users = {};
for (const [name, role] of [['Riya (consultant)', 'consultant'], ['Arun (approver)', 'approver'], ['Meera (admin)', 'admin']])
  users[role] = await createSession(store, tenant, (await addUser(store, tenant, { email: `${role}@demo.test`, display_name: name, role })).id, key);
// The demo never calls the Claude API: a scripted client looks up the run with one read-only tool and answers from it.
const scripted = { beta: { messages: { create: async p => {
  const last = p.messages[p.messages.length - 1];
  const result = Array.isArray(last.content) && last.content.find(c => c.type === 'tool_result');
  const runId = (p.system.match(/run being discussed is ([0-9a-f-]{36})/) || [])[1];
  if (!result && runId) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `t${Date.now()}`, name: 'get_run_state', input: { run_id: runId } }] };
  let text = 'Demo copilot (scripted, no model call). Open a run to ask about it.';
  if (result) { try { const st = JSON.parse(typeof result.content === 'string' ? result.content : result.content[0].text);
    text = `Demo copilot (scripted, no model call). Run "${st.run.name}" is at stage ${st.run.current_stage}, status ${st.run.status}. ${st.issues.filter(i => i.status === 'open').length} finding types are open.`; } catch { text = 'Demo copilot: could not read the run.'; } }
  return { stop_reason: 'end_turn', content: [{ type: 'text', text }] };
} } } };
const ctx = contextFactory({ store, dataRoot: root, copilotClient: scripted });
const port = Number(process.env.DATAWIZ_API_PORT || 8787);
await listen(createApi({ store, sessionKey: key, contextFor: ctx.contextFor, log: e => console.error(e) }), port);
console.log(`DataWiz demo on http://127.0.0.1:${port}  (tenant ${tenant}, mock Oracle ${mock.url})`);
console.log(`consultant token: ${users.consultant}`);
console.log(`approver token:   ${users.approver}`);
console.log(`admin token:      ${users.admin}`);
