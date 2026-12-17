#!/usr/bin/env node
// oracle-hcm-mcp: uploads approved HDL zips to the tenant's Oracle pod and reports progress and results.
// Bound to one tenant (DATAWIZ_TENANT_ID) and connects to Postgres as datawiz_oracle, the only role that can read Oracle secrets.
import { TenantStore, createPool } from '@datawiz/core';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createOracleTools, callOracleTool } from './tools.js';

const tenantId = process.env.DATAWIZ_TENANT_ID;
if (!/^[0-9a-f-]{36}$/i.test(tenantId || '')) { console.error('DATAWIZ_TENANT_ID must be a tenant UUID'); process.exit(2); }
const store = new TenantStore({ pool: createPool({ role: 'oracle', max: 4 }) });
const tools = createOracleTools({ store, tenantId });
const server = new McpServer({ name: 'datawiz-oracle-hcm', version: '0.1.0' });
// Every other tool writes to the database (verified_at, progress, results); lookup_reference only reads from the pod.
const READ_ONLY = new Set(['lookup_reference', 'load_messages']);
for (const [name, t] of Object.entries(tools)) {
  server.registerTool(name, { description: t.description, inputSchema: t.input, annotations: { readOnlyHint: READ_ONLY.has(name), destructiveHint: false, openWorldHint: true } }, async args => {
    try { return { content: [{ type: 'text', text: JSON.stringify(await callOracleTool(tools, name, args), null, 1) }] }; }
    catch (err) { return { isError: true, content: [{ type: 'text', text: err.issues ? `invalid input: ${JSON.stringify(err.issues)}` : err.message }] }; }
  });
}
await server.connect(new StdioServerTransport());
process.stdin.on('close', async () => { await store.close().catch(() => {}); process.exit(0); });
