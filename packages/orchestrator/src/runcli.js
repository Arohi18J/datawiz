// Work a migration run from the command line, as a named person of the organisation (no browser sign-in).
// Used when the person asks Claude, in chat, to run DataWiz for them. Every action is audited under that person,
// approvals go through decideGate (server-side gate rules and DB triggers still decide), and submitting to Oracle
// still needs the person's explicit yes: this tool only records the approval it is told to record.
//
//   dw run list     <tenant> <user>
//   dw run start    <tenant> <user> <folder> <name>
//   dw run show     <tenant> <user> <run>              (stage, what it waits for, the review)
//   dw run continue <tenant> <user> <run>
//   dw run fixes    <tenant> <user> <run> <json|@file>  ({ codes, constants, cell_edits, exclude_records, ignore, reference_data, expected_round })
//   dw run scope    <tenant> <user> <run> <json|@file>  ([{ object_name, included }])
//   dw run mappings <tenant> <user> <run> <json|@file>
//   dw run approve  <tenant> <user> <run> <gate> [comment] [sha256]   (gate: scope|fixes|mapping|submit; submit needs the zip sha256)
//   dw run reject   <tenant> <user> <run> <gate> <reason>
//   dw run rewind   <tenant> <user> <run> <stage> <reason>
//   dw run progress <tenant> <user> <run>
//   dw run results  <tenant> <user> <run> [json|@file]  ({ object_name, status, limit, offset })
//   dw run activity <tenant> <user> <run>
import { readFileSync } from 'node:fs';
import { TenantStore } from '@datawiz/core';
import { contextFactory } from './context.js';
import { decideGate } from './access.js';

const json = v => (v == null ? undefined : JSON.parse(v.startsWith('@') ? readFileSync(v.slice(1), 'utf8') : v));
const USAGE = 'usage: dw run list|start|show|continue|fixes|scope|mappings|approve|reject|rewind|progress|results|activity <tenant> <user> ...';

export async function main(a) {
  const [sub, tenant, userId, ...rest] = a;
  if (!sub || !tenant || !userId) { console.error(USAGE); process.exitCode = 2; return; }
  const store = new TenantStore();
  const ctx = contextFactory({ store, dataRoot: process.env.DATAWIZ_DATA_ROOT });
  try {
    const u = await store.withTenant(tenant, async tx => (await tx.query(
      'select id, display_name, role from dw.app_user where id = $1 and disabled_at is null', [userId])).rows[0]);
    if (!u) throw new Error('no active person with that id in this organisation');
    const user = { ...u, tenant_id: tenant };
    const c = await ctx.contextFor(user);
    const [run, x, y, z] = rest;
    const gate = decision => c.pipeline.withLease(run, () => decideGate(store, user,
      { run_id: run, gate: x, decision, comment: y || (decision === 'approved' ? 'approved in chat' : undefined), expected_sha256: z }));
    const actions = {
      list: () => c.storeTools.call('list_runs', { limit: 50 }),
      start: () => c.pipeline.start({ source_folder: run, name: x }),
      show: () => c.pipeline.view(run),
      continue: () => c.pipeline.step(run),
      fixes: () => c.pipeline.chooseFixes(run, json(x)),
      scope: () => c.pipeline.setScope(run, json(x)),
      mappings: () => c.pipeline.saveMappings(run, json(x)),
      approve: () => gate('approved'),
      reject: () => gate('rejected'),
      rewind: () => c.pipeline.rewind(run, x, y),
      progress: () => c.oracle.call('get_status', { run_id: run }),
      results: () => c.oracle.call('get_results', { run_id: run, ...(json(x) || {}) }),
      activity: () => c.pipeline.activity(run)
    };
    if (!actions[sub]) { console.error(USAGE); process.exitCode = 2; return; }
    console.log(JSON.stringify(await actions[sub](), null, 1));
  } catch (err) {
    console.error(`${err.status ? `${err.status} ` : ''}${err.message}`); process.exitCode = 1;
  } finally { await ctx.close(); await store.close(); }
}
