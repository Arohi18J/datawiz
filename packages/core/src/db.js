// Tenant-scoped database access. Every query runs inside a transaction with app.tenant_id set,
// so Postgres row-level security limits it to that tenant. Connects as a NOBYPASSRLS role.
import './env.js';
import pg from 'pg';
import { lookupHash, LocalKek, newDek, encrypt, decrypt, keyVersionOf } from './crypto.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const e = process.env;

/** role 'app' (default) or 'oracle' (only oracle-hcm-mcp: may read Oracle credentials). */
export function createPool(opts = {}) {
  const { role = 'app', ...rest } = opts;
  const [user, password] = role === 'oracle' ? [e.PG_ORACLE_USER, e.PG_ORACLE_PASSWORD] : [e.PG_APP_USER, e.PG_APP_PASSWORD];
  return new pg.Pool({ host: e.PG_HOST, port: +e.PG_PORT, database: e.PG_DATABASE, user, password, max: 10, ...rest });
}

export class TenantStore {
  /** kek: the active KEK. keks: older KEKs by id, so keys wrapped before a KEK rotation still unwrap. */
  constructor({ pool = createPool(), kek = new LocalKek(), keks = [], dekTtlMs = 5 * 60_000 } = {}) {
    this.pool = pool; this.kek = kek; this.dekTtlMs = dekTtlMs;
    this.keks = new Map([kek, ...keks].map(k => [k.id, k]));
    this.rings = new Map(); // tenantId -> { active, keys: Map(version -> dek), exp }
  }

  /** Create a tenant with a fresh wrapped DEK (version 1) and default settings. Returns the tenant id. */
  async provisionTenant(slug, name) {
    const wrapped = await this.kek.wrap(newDek(), slug);
    const r = await this.pool.query('select dw.provision_tenant($1,$2,$3,$4) as id', [slug, name, wrapped, this.kek.id]);
    return r.rows[0].id;
  }

  /** Run fn(tx) in one transaction bound to the tenant. tx has query(), async enc(), async dec(). */
  async withTenant(tenantId, fn) {
    if (!UUID.test(tenantId || '')) throw new Error('withTenant: tenant id must be a UUID');
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      const tx = {
        tenantId,
        query: (sql, params) => client.query(sql, params),
        enc: async (context, v) => { const r = await this.#ring(tenantId); return encrypt(r.keys.get(r.active), tenantId, context, v, r.active); },
        // Keyed lookup hash (e.g. email) with the tenant's first key, so it stays stable across key rotation.
        lookup: async v => { const r = await this.#ring(tenantId); return lookupHash(r.keys.get(Math.min(...r.keys.keys())), v); },
        dec: async (context, b) => {
          if (b === null || b === undefined) return null;
          const r = await this.#ring(tenantId), v = keyVersionOf(b), k = r.keys.get(v);
          if (!k) throw Object.assign(new Error(`key version ${v} unavailable`), { code: 'KEY_UNAVAILABLE' });
          return decrypt(k, tenantId, context, b);
        }
      };
      const out = await fn(tx);
      await client.query('commit');
      return out;
    } catch (err) {
      await client.query('rollback').catch(() => {});
      throw err;
    } finally { client.release(); }
  }

  /** Load and unwrap every live key version of the tenant (cached for dekTtlMs). */
  async #ring(tenantId) {
    const c = this.rings.get(tenantId);
    if (c && c.exp > Date.now()) return c;
    const rows = await this.#keyRows(tenantId);
    if (!rows.length) throw new Error('tenant not found');
    if (rows.some(r => r.destroyed_at)) throw Object.assign(new Error('tenant key destroyed'), { code: 'KEY_DESTROYED' });
    const keys = new Map();
    for (const r of rows) keys.set(r.version, await this.#kekFor(r.kek_id).unwrap(r.wrapped_dek, r.slug));
    const active = Math.max(...rows.filter(r => !r.retired_at).map(r => r.version));
    const ring = { active, keys, exp: Date.now() + this.dekTtlMs };
    this.rings.set(tenantId, ring);
    return ring;
  }

  async #keyRows(tenantId) {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      const r = await client.query('select k.version, k.wrapped_dek, k.kek_id, k.retired_at, k.destroyed_at, t.slug from dw.tenant_dek k join dw.tenant t on t.id = k.tenant_id order by k.version');
      await client.query('commit');
      return r.rows;
    } finally { client.release(); }
  }

  #kekFor(id) {
    const k = this.keks.get(id);
    if (!k) throw Object.assign(new Error(`KEK ${id} is not configured`), { code: 'KEK_UNAVAILABLE' });
    return k;
  }

  /** Data-key rotation: new writes use a new DEK version; older versions still decrypt existing data. */
  async rotateDek(tenantId) {
    const v = await this.withTenant(tenantId, async tx => {
      const slug = (await tx.query('select slug from dw.tenant')).rows[0].slug;
      return (await tx.query('select dw.rotate_current_tenant_dek($1,$2) v', [await this.kek.wrap(newDek(), slug), this.kek.id])).rows[0].v;
    });
    this.rings.delete(tenantId);
    return v;
  }

  /** KEK rotation: re-wrap every key version that is not wrapped by the active KEK. DEKs (and data) are unchanged. */
  async rewrapKeys(tenantId) {
    const rows = await this.#keyRows(tenantId);
    let n = 0;
    await this.withTenant(tenantId, async tx => {
      for (const r of rows.filter(r => r.wrapped_dek && r.kek_id !== this.kek.id)) {
        const dek = await this.#kekFor(r.kek_id).unwrap(r.wrapped_dek, r.slug);
        await tx.query('select dw.rewrap_current_tenant_dek($1,$2,$3)', [r.version, await this.kek.wrap(dek, r.slug), this.kek.id]);
        n++;
      }
    });
    this.rings.delete(tenantId);
    return n;
  }

  /** Crypto-shred: destroy every wrapped DEK, making all *_enc values of the tenant unreadable. */
  async shredTenant(tenantId) {
    await this.withTenant(tenantId, tx => tx.query('select dw.shred_current_tenant_key()'));
    this.rings.delete(tenantId);
  }

  /** Store Oracle credentials (write-only for the app role; only the oracle role can read them back). */
  async setOracleConnection(tenantId, { podUrl, environment, authType = 'basic', username, secret }) {
    await this.withTenant(tenantId, async tx => tx.query('select dw.set_oracle_connection($1,$2,$3,$4,$5)',
      [podUrl, environment, authType, await tx.enc('oracle_connection.username', username), await tx.enc('oracle_connection.secret', secret)]));
  }

  async getSettings(tenantId) {
    return this.withTenant(tenantId, async tx => (await tx.query('select allow_raw_pii_to_llm, allow_production_loads, retention_days, llm_data_region, require_four_eyes, source_system_owner from dw.tenant_settings')).rows[0]);
  }

  async close() { await this.pool.end(); }
}
