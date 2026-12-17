#!/usr/bin/env node
// store-mcp: MCP server over stdio. One process per tenant session; the tenant is fixed at start
// (DATAWIZ_TENANT_ID, DATAWIZ_ACTOR are set by the orchestrator after it authenticates the user).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { TenantStore } from '@datawiz/core';
import { tools, callTool } from './tools.js';

const ctx = { tenantId: process.env.DATAWIZ_TENANT_ID, actor: process.env.DATAWIZ_ACTOR || 'agent' };
if (!/^[0-9a-f-]{36}$/i.test(ctx.tenantId || '')) { console.error('DATAWIZ_TENANT_ID (uuid) is required'); process.exit(2); }

const store = new TenantStore();
const server = new McpServer({ name: 'datawiz-store', version: '0.1.0' });

for (const [name, t] of Object.entries(tools)) {
  server.registerTool(name, { description: t.description, inputSchema: t.input }, async args => {
    try {
      const out = await callTool(store, ctx, name, args);
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }] };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: err.issues ? `invalid input: ${JSON.stringify(err.issues)}` : err.message }] };
    }
  });
}

await server.connect(new StdioServerTransport());
const stop = async () => { await store.close().catch(() => {}); process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop); process.stdin.on('close', stop);
