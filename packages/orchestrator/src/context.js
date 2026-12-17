// Per-person working context. Shared per tenant in this process: the Oracle process and the copilot conversations.
// Run locks are database leases (shared by every API instance); copilot usage limits are counted in the database too.
// Built per request: tools with the person as the actor, and file tools with the tenant's current masking setting.
import { storeToolset, filesToolset, oracleToolsetStdio } from './toolsets.js';
import { createPipeline } from './pipeline.js';
import { createCopilot } from './copilot.js';
import { createLive } from './live.js';

/** opts: { store, dataRoot, oracleFor(tenantId) → toolset, copilotClient?, targetEnvironment?, copilotLimits?: { perHour, perDay } } */
export function contextFactory({ store, dataRoot, oracleFor = t => oracleToolsetStdio(t, process.env), copilotClient, targetEnvironment, leaseMs,
  copilotLimits = { perHour: 30, perDay: 500 } }) {
  // Each message to the copilot can start up to 12 model calls, so messages are capped per person per hour and per tenant per day.
  const meter = user => store.withTenant(user.tenant_id, async tx => {
    const mine = (await tx.query(`insert into dw.copilot_usage (tenant_id, user_id, hour, messages) values ($1, $2, date_trunc('hour', now()), 1)
      on conflict (tenant_id, user_id, hour) do update set messages = dw.copilot_usage.messages + 1 returning messages`, [user.tenant_id, user.id])).rows[0].messages;
    const day = (await tx.query("select coalesce(sum(messages), 0)::int n from dw.copilot_usage where hour > now() - interval '24 hours'")).rows[0].n;
    if (mine > copilotLimits.perHour) throw Object.assign(new Error(`copilot limit reached (${copilotLimits.perHour} messages an hour); try again later`), { status: 429 });
    if (day > copilotLimits.perDay) throw Object.assign(new Error(`your organisation's copilot limit for today (${copilotLimits.perDay} messages) is reached`), { status: 429 });
  });
  const perTenant = new Map();
  const live = createLive();
  const oracleOf = async t => {
    let o = await t.oracle;
    if (o.alive === false) { t.oracle = Promise.resolve(oracleFor(t.id)); o = await t.oracle; } // restart a stopped child
    return o;
  };
  const tenant = tenantId => {
    if (!perTenant.has(tenantId)) {
      const t = { id: tenantId, conversations: new Map(), reviews: new Map() };
      t.oracle = Promise.resolve(oracleFor(tenantId)).catch(err => { perTenant.delete(tenantId); throw err; });
      perTenant.set(tenantId, t);
    }
    return perTenant.get(tenantId);
  };
  return {
    async contextFor(user) {
      const t = tenant(user.tenant_id);
      const actor = `user:${user.id}`;
      const oracle = await oracleOf(t);
      const files = await filesToolset(store, user.tenant_id, { dataRoot, actor });
      const storeTools = storeToolset(store, user.tenant_id, actor);
      const copilot = createCopilot({ ...(copilotClient ? { client: copilotClient } : {}), conversations: t.conversations,
        toolsets: [storeToolset(store, user.tenant_id, `copilot for ${actor}`), files, oracle] });
      const chat = async (u, m) => { await meter(u); return copilot.chat(u, m); };
      return { files, oracle, storeTools, copilot: { ...copilot, chat }, live: { since: (runId, n, wait) => live.since(`${user.tenant_id}:${runId}`, n, wait) },
        pipeline: createPipeline({ store: storeTools, files, oracle, db: store, tenantId: user.tenant_id, actor, reviewCache: t.reviews, targetEnvironment, live, ...(leaseMs ? { leaseMs } : {}) }) };
    },
    async close() { for (const t of perTenant.values()) { const o = await t.oracle.catch(() => null); await o?.close(); } }
  };
}
