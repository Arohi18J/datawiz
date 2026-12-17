// The three MCP tool servers as toolsets the orchestrator and the copilot call: { list(), call(name, args), close() }.
// store and files run in this process, bound to one tenant. oracle-hcm runs as its own process over MCP stdio,
// so the Oracle credentials and the datawiz_oracle database role never enter the orchestrator.
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Sandbox, catalogFor } from '@datawiz/core';
import { tools as storeTools, callTool } from '@datawiz/store-mcp/src/tools.js';
import { createFileTools, callFileTool } from '@datawiz/files-mcp/src/tools.js';
import { runHooks } from '@datawiz/files-mcp/src/runstore.js';
import { createOracleTools, callOracleTool } from '@datawiz/oracle-hcm-mcp/src/tools.js';

const describe = defs => Object.entries(defs).map(([name, t]) => ({ name, description: t.description, input: t.input, mutates: !!t.mutates }));

export function storeToolset(store, tenantId, actor) {
  return { list: () => describe(storeTools), call: (name, args) => callTool(store, { tenantId, actor }, name, args), close: async () => {} };
}

export async function filesToolset(store, tenantId, { dataRoot, actor } = {}) {
  const s = await store.getSettings(tenantId).catch(() => null); // unreadable settings: stay masked
  const catalog = await store.withTenant(tenantId, tx => catalogFor(tx)); // built-in objects plus the project's Oracle templates
  const tools = createFileTools(new Sandbox(tenantId, dataRoot), { allowRawPii: s?.allow_raw_pii_to_llm === true }, catalog, runHooks(store, tenantId, actor));
  const defs = describe(tools).map(d => ({ ...d, mutates: ['apply_fixes', 'write_hdl', 'write_correction'].includes(d.name) }));
  return { list: () => defs, call: (name, args) => callFileTool(tools, name, args), close: async () => {} };
}

/** In-process oracle tools, for tests against the mock pod only. */
export function oracleToolsetInProcess(deps) {
  const tools = createOracleTools(deps);
  return { list: () => describe(tools), call: (name, args) => callOracleTool(tools, name, args), close: async () => {} };
}

// What oracle-hcm-mcp needs, and nothing else: no app-role password, session key or Claude API key. The env file is
// switched off so the child cannot read .env.local for the rest.
const ORACLE_ENV = ['PG_HOST', 'PG_PORT', 'PG_DATABASE', 'PG_ORACLE_USER', 'PG_ORACLE_PASSWORD', 'DATAWIZ_DEV_KEK', 'DATAWIZ_DATA_ROOT',
  'DATAWIZ_ORACLE_MOCK_URL', 'DATAWIZ_ORACLE_HOSTS', 'SystemRoot', 'SYSTEMROOT', 'PATH', 'Path', 'TEMP', 'TMP', 'HOME', 'USERPROFILE'];
export const oracleChildEnv = env => ({ ...Object.fromEntries(ORACLE_ENV.filter(k => env[k] !== undefined).map(k => [k, env[k]])), DATAWIZ_ENV_FILE: '<none>' });

/** oracle-hcm-mcp in its own process, given only oracleChildEnv(env). */
export async function oracleToolsetStdio(tenantId, env = process.env, { timeoutMs = 15 * 60 * 1000 } = {}) {
  const transport = new StdioClientTransport({ command: process.execPath, env: { ...oracleChildEnv(env), DATAWIZ_TENANT_ID: tenantId },
    args: [fileURLToPath(new URL('../../oracle-hcm-mcp/src/server.js', import.meta.url))] });
  const client = new Client({ name: 'datawiz-orchestrator', version: '0.1.0' });
  let alive = true;
  client.onclose = () => { alive = false; };
  await client.connect(transport);
  const listed = (await client.listTools()).tools;
  return {
    list: () => listed.map(t => ({ name: t.name, description: t.description, jsonSchema: t.inputSchema, mutates: !t.annotations?.readOnlyHint })),
    call: async (name, args) => {
      if (!alive) throw Object.assign(new Error('the Oracle connection process stopped; retry'), { status: 503, dead: true });
      const r = await client.callTool({ name, arguments: args ?? {} }, undefined, { timeout: timeoutMs }); // an upload can take minutes
      const text = r.content?.[0]?.text ?? '';
      if (r.isError) throw Object.assign(new Error(text), { status: 409 });
      try { return JSON.parse(text); } catch { throw new Error('unexpected answer from the Oracle connection process'); }
    },
    get alive() { return alive; },
    close: () => client.close()
  };
}
