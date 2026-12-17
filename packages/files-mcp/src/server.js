#!/usr/bin/env node
// files-mcp: legacy-file analysis (writes only under work/<run>/: corrected copies and HDL files) over stdio, bound to one tenant's sandbox (DATAWIZ_TENANT_ID).
import { TenantStore } from '@datawiz/core';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Sandbox } from './sandbox.js';
import { createFileTools, callFileTool } from './tools.js';
import { runHooks } from './runstore.js';

let sandbox;
try { sandbox = new Sandbox(process.env.DATAWIZ_TENANT_ID); }
catch (err) { console.error(err.message); process.exit(2); }

// Masking policy comes from the tenant's settings in the database; if they cannot be read, stay masked.
let policy = { allowRawPii: false }, hooks = null;
const store = new TenantStore();
try {
  const s = await store.getSettings(process.env.DATAWIZ_TENANT_ID);
  policy = { allowRawPii: s?.allow_raw_pii_to_llm === true };
  hooks = runHooks(store, process.env.DATAWIZ_TENANT_ID);
} catch (err) { console.error(`database unavailable: PII stays masked and write_hdl is off: ${err.message}`); }

const tools = createFileTools(sandbox, policy, undefined, hooks);
const server = new McpServer({ name: 'datawiz-legacy-files', version: '0.1.0' });
for (const [name, t] of Object.entries(tools)) {
  server.registerTool(name, { description: t.description, inputSchema: t.input, annotations: { readOnlyHint: !['apply_fixes', 'write_hdl'].includes(name), destructiveHint: false } }, async args => {
    try { return { content: [{ type: 'text', text: JSON.stringify(await callFileTool(tools, name, args), null, 1) }] }; }
    catch (err) { return { isError: true, content: [{ type: 'text', text: err.issues ? `invalid input: ${JSON.stringify(err.issues)}` : err.message }] }; }
  });
}
await server.connect(new StdioServerTransport());
process.stdin.on('close', async () => { await store.close().catch(() => {}); process.exit(0); });
