// End-to-end: start store-mcp over stdio as an MCP client would, bound to a fresh tenant.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TenantStore } from '@datawiz/core';

test('store-mcp over stdio: tools listed, tenant bound, no approval tool', async () => {
  const store = new TenantStore();
  const tenant = await store.provisionTenant(`t-mcp-${randomBytes(3).toString('hex')}`, 'MCP test');
  await store.close();
  const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/server.js', import.meta.url))],
    env: { ...process.env, DATAWIZ_TENANT_ID: tenant, DATAWIZ_ACTOR: 'mcp-test' } });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(transport);
  try {
    const names = (await client.listTools()).tools.map(t => t.name);
    assert.ok(names.includes('create_run') && names.includes('check_gate'));
    assert.ok(!names.some(n => /approv/.test(n) && n !== 'remember_approved_mappings'), 'agent must not have an approve tool');
    const who = JSON.parse((await client.callTool({ name: 'get_tenant', arguments: {} })).content[0].text);
    assert.equal(who.id, tenant);
    const run = JSON.parse((await client.callTool({ name: 'create_run', arguments: { name: 'stdio run', source_folder: 'legacy' } })).content[0].text);
    // Every migration gets the next number for its tenant, and can be found by it or by its name.
    const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
    const run2 = await call('create_run', { name: 'second stdio run', source_folder: 'legacy' });
    assert.ok(Number.isInteger(run.run_no) && run2.run_no === run.run_no + 1, `numbers follow on: ${run.run_no}, ${run2.run_no}`);
    const ref = `DW-${String(run2.run_no).padStart(4, '0')}`;
    for (const q of [ref, ref.toLowerCase(), String(run2.run_no)]) assert.equal((await call('list_runs', { q }))[0].id, run2.id, `found by ${q}`);
    const byName = await call('list_runs', { q: 'second stdio' });
    assert.ok(byName.some(r => r.id === run2.id) && !byName.some(r => r.id === run.id), 'found by name only');
    assert.equal((await call('list_runs', { q: 'NoSuchObject' })).length, 0);
    assert.equal((await call('list_runs', { q: '100%_' })).length, 0, 'wildcards are taken literally');
    const gate = JSON.parse((await client.callTool({ name: 'check_gate', arguments: { run_id: run.id, gate: 'submit' } })).content[0].text);
    assert.equal(gate.approved, false);
    const bad = await client.callTool({ name: 'advance_stage', arguments: { run_id: run.id, stage: 'upload' } });
    assert.equal(JSON.parse(bad.content[0].text).moved, false);
  } finally { await client.close(); }
});
