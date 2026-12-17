// People: users per tenant, signed session tokens, and the human approval API.
// Approvals are made only here, by a signed-in person with the approver or admin role; no agent tool can make one.
import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { recordApproval, gateStatus, GATES, audit } from '@datawiz/core';

const GATE_STAGE = { scope: 'scope', fixes: 'fix', mapping: 'map', submit: 'transform' };
export const ROLES = ['viewer', 'consultant', 'approver', 'admin'];
const CAN = {
  read: ['viewer', 'consultant', 'approver', 'admin'],
  work: ['consultant', 'approver', 'admin'], // start runs, choose fixes, edit mappings, ask the copilot to change drafts
  approve: ['approver', 'admin'],
  admin: ['admin'] // end other people's sessions, disable users
};
export class AccessError extends Error { constructor(m, status = 403) { super(m); this.status = status; } }
export function allow(user, what) { if (!CAN[what].includes(user.role)) throw new AccessError(`${user.role} cannot ${what}`); }

export async function addUser(store, tenantId, { email, display_name, role }) {
  if (!ROLES.includes(role)) throw new Error(`role must be one of ${ROLES.join(', ')}`);
  return store.withTenant(tenantId, async tx => (await tx.query(
    'insert into dw.app_user (tenant_id, email_hash, email_enc, display_name, role) values ($1,$2,$3,$4,$5) returning id, display_name, role',
    [tenantId, await tx.lookup(email), await tx.enc('app_user.email', email.trim().toLowerCase()), display_name, role])).rows[0]);
}

// Tokens: base64url(json claims).base64url(hmac). The tenant comes only from a verified token, never from the request.
const b64 = b => Buffer.from(b).toString('base64url');
function sessionKey(key) {
  if (!key || key.length < 32) throw new Error('DATAWIZ_SESSION_KEY must be set (32+ characters)');
  return key;
}
export function issueToken({ tenant_id, user_id, session_id }, key, ttlSec = 8 * 3600) {
  const body = b64(JSON.stringify({ t: tenant_id, u: user_id, ...(session_id ? { s: session_id } : {}), exp: Math.floor(Date.now() / 1000) + ttlSec }));
  return `${body}.${b64(createHmac('sha256', sessionKey(key)).update(body).digest())}`;
}
export function verifyToken(token, key) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) throw new AccessError('sign in first', 401);
  const want = createHmac('sha256', sessionKey(key)).update(body).digest(), got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new AccessError('invalid session', 401);
  let c; try { c = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { throw new AccessError('invalid session', 401); }
  if (!(c.exp > Date.now() / 1000)) throw new AccessError('session expired', 401);
  if (![c.t, c.u, c.s].every(x => /^[0-9a-f-]{36}$/i.test(String(x)))) throw new AccessError('invalid session', 401);
  return { tenant_id: c.t, user_id: c.u, session_id: c.s };
}
/** A new signed-in session: a row the person or an admin can end before it expires, and the token that names it. */
export async function createSession(store, tenantId, userId, key, ttlSec = 8 * 3600) {
  const id = await store.withTenant(tenantId, async tx => (await tx.query(
    "insert into dw.app_session (tenant_id, user_id, expires_at) select $1, id, now() + make_interval(secs => $3) from dw.app_user where id = $2 and disabled_at is null returning id",
    [tenantId, userId, ttlSec])).rows[0]?.id);
  if (!id) throw new AccessError('user not found or disabled', 404);
  await store.withTenant(tenantId, tx => audit(tx, `user:${userId}`, 'session.created', id, { ttl_sec: ttlSec }));
  return issueToken({ tenant_id: tenantId, user_id: userId, session_id: id }, key, ttlSec);
}
/** The signed-in person, read fresh on every request: the session must be live and the user enabled, so sign-out, revocation, role changes and removal apply at once. */
export async function loadUser(store, claims) {
  const u = await store.withTenant(claims.tenant_id, async tx => (await tx.query(
    `select u.id, u.display_name, u.role from dw.app_user u join dw.app_session s on s.user_id = u.id
      where u.id = $1 and s.id = $2 and u.disabled_at is null and s.revoked_at is null and s.expires_at > now()`, [claims.user_id, claims.session_id])).rows[0]);
  if (!u) throw new AccessError('session ended; sign in again', 401);
  return { ...u, tenant_id: claims.tenant_id, session_id: claims.session_id };
}
/** The organisation's people, for admins: name, role, email, whether disabled, and how many sessions are live. */
export async function listUsers(store, admin) {
  allow(admin, 'admin');
  return store.withTenant(admin.tenant_id, async tx => {
    const rows = (await tx.query(`select u.id, u.display_name, u.role, u.email_enc, u.disabled_at, u.created_at,
        (select count(*)::int from dw.app_session s where s.user_id = u.id and s.revoked_at is null and s.expires_at > now()) as live_sessions
      from dw.app_user u order by u.disabled_at nulls first, u.display_name`)).rows;
    return Promise.all(rows.map(async r => ({ id: r.id, name: r.display_name, role: r.role, email: await tx.dec('app_user.email', r.email_enc),
      disabled: !!r.disabled_at, live_sessions: r.live_sessions, created_at: r.created_at })));
  });
}
/** An admin hands a person a sign-in token (until single sign-on). The token is shown once and not stored. */
export async function issueFor(store, admin, userId, key, ttlSec = 8 * 3600) {
  allow(admin, 'admin');
  if (!/^[0-9a-f-]{36}$/i.test(String(userId))) throw new AccessError('user id must be a UUID', 400);
  const token = await createSession(store, admin.tenant_id, userId, key, ttlSec);
  await store.withTenant(admin.tenant_id, tx => audit(tx, `user:${admin.id}`, 'session.issued', userId, { ttl_sec: ttlSec }));
  return { token, expires_in_hours: ttlSec / 3600 };
}

/** Signing out ends this session only. */
export async function endSession(store, user) {
  await store.withTenant(user.tenant_id, async tx => {
    await tx.query("update dw.app_session set revoked_at = now(), revoked_by = $2 where id = $1 and revoked_at is null", [user.session_id, `user:${user.id}`]);
    await audit(tx, `user:${user.id}`, 'session.ended', user.session_id, {});
  });
  return { ended: true };
}
/** An admin ends every session of a person, and can disable them so they cannot sign in again. */
export async function revokeUser(store, admin, userId, { disable = false } = {}) {
  allow(admin, 'admin');
  if (!/^[0-9a-f-]{36}$/i.test(String(userId))) throw new AccessError('user id must be a UUID', 400);
  return store.withTenant(admin.tenant_id, async tx => {
    const u = (await tx.query('select id, role from dw.app_user where id = $1 for update', [userId])).rows[0];
    if (!u) throw new AccessError('user not found', 404);
    if (disable && userId === admin.id) throw new AccessError('you cannot disable yourself', 409);
    if (disable && u.role === 'admin' && !(await tx.query("select 1 from dw.app_user where role = 'admin' and disabled_at is null and id <> $1", [userId])).rowCount)
      throw new AccessError('this is the last admin of the organisation', 409);
    const n = (await tx.query("update dw.app_session set revoked_at = now(), revoked_by = $2 where user_id = $1 and revoked_at is null", [userId, `user:${admin.id}`])).rowCount;
    if (disable) await tx.query('update dw.app_user set disabled_at = now() where id = $1 and disabled_at is null', [userId]);
    await audit(tx, `user:${admin.id}`, disable ? 'user.disabled' : 'user.sessions_revoked', userId, { sessions: n });
    return { sessions_ended: n, disabled: disable };
  });
}

/**
 * A person's decision on a gate. For the submit gate the approval names the current HDL zip (read here, not sent by the
 * browser), so what is uploaded is exactly what was approved; the mapping gate pins the mapping digest in recordApproval.
 */
export async function decideGate(store, user, { run_id, gate, decision = 'approved', comment = null, expected_sha256 = null }) {
  allow(user, 'approve');
  if (!GATES.includes(gate)) throw new AccessError(`unknown gate ${gate}`, 400);
  if (!['approved', 'rejected'].includes(decision)) throw new AccessError('decision must be approved or rejected', 400);
  return store.withTenant(user.tenant_id, async tx => {
    const run = (await tx.query('select id, current_stage, status from dw.migration_run where id = $1 for update', [run_id])).rows[0];
    if (!run) throw new AccessError('run not found', 404);
    if (run.status === 'cancelled') throw new AccessError('this migration was stopped; start a new one instead', 409);
    // A gate is decided only while the run waits at it, so nothing is approved before a person could see what it covers.
    if (GATE_STAGE[gate] !== run.current_stage) throw new AccessError(`the ${gate} gate is decided in the ${GATE_STAGE[gate]} stage; this run is in ${run.current_stage}`, 409);
    let artifact_sha256 = null;
    if (gate === 'submit') {
      const z = (await tx.query("select sha256 from dw.hdl_file where run_id = $1 and object_name = '(zip)' and superseded_at is null order by created_at desc limit 1", [run_id])).rows[0];
      if (!z && decision === 'approved') throw new AccessError('there is no HDL file to approve yet', 409);
      artifact_sha256 = z?.sha256 ?? null;
      // An approver approves the zip they saw; if it was rebuilt since, they must look again.
      if (decision === 'approved' && !expected_sha256) throw new AccessError('say which HDL zip you approve (expected_sha256 from the review)', 400);
      if (expected_sha256 && expected_sha256 !== artifact_sha256) throw new AccessError('the HDL zip changed since you looked; reload and review it again', 409);
    }
    try {
      const id = await recordApproval(tx, { run_id, gate, decision, decided_by: `user:${user.id}`, comment, artifact_sha256 });
      return { approval_id: id, ...(await gateStatus(tx, run_id, gate)), decided_by_name: user.display_name };
    } catch (err) {
      if (err.code === 'MAPPING_INCOMPLETE' || err.code === 'OPEN_ERRORS' || err.code === '23514') throw new AccessError(err.message, 409);
      throw err;
    }
  });
}

// ---------------------------------------------------------------- projects
// A project is a tenant: its own Oracle instance, files, runs, people and key. Projects are linked to each other; a person
// sees (and may switch to) a linked project only where an enabled account with the same email exists there.
const emailOf = (store, user) => store.withTenant(user.tenant_id, async tx => {
  const r = (await tx.query('select email_enc from dw.app_user where id = $1', [user.id])).rows[0];
  return r ? tx.dec('app_user.email', r.email_enc) : null;
});
const projectInfo = (store, tenantId) => store.withTenant(tenantId, async tx => {
  const t = (await tx.query("select id, name, status from dw.tenant")).rows[0];
  const o = (await tx.query('select pod_url, environment, verified_at from dw.oracle_connection')).rows[0];
  let host = null;
  try { host = o?.pod_url ? new URL(o.pod_url).hostname.split('.')[0] : null; } catch { /* not a URL */ }
  return t ? { id: t.id, name: t.name, active: t.status === 'active', instance: host, environment: o?.environment ?? null, connected: !!o?.verified_at } : null;
});
const memberIn = (store, tenantId, email) => store.withTenant(tenantId, async tx => (await tx.query(
  'select id, display_name, role from dw.app_user where email_hash = $1 and disabled_at is null', [await tx.lookup(email.trim().toLowerCase())])).rows[0] ?? null);

export async function listProjects(store, user) {
  const email = await emailOf(store, user);
  const linked = await store.withTenant(user.tenant_id, async tx => (await tx.query('select linked_tenant_id as id from dw.project_link order by created_at')).rows.map(r => r.id));
  const out = [{ ...(await projectInfo(store, user.tenant_id)), current: true, role: user.role }];
  for (const id of linked) {
    const p = await projectInfo(store, id).catch(() => null);
    const me = p?.active && email ? await memberIn(store, id, email).catch(() => null) : null;
    if (me) out.push({ ...p, current: false, role: me.role });
  }
  return out;
}

/** A session in a linked project, for the same person (same email, enabled there). */
export async function switchProject(store, user, targetId, key, ttlSec = 12 * 3600) {
  if (!/^[0-9a-f-]{36}$/i.test(String(targetId))) throw new AccessError('project id must be a UUID', 400);
  if (targetId === user.tenant_id) throw new AccessError('you are already in this project', 400);
  const linked = await store.withTenant(user.tenant_id, async tx => (await tx.query('select 1 from dw.project_link where linked_tenant_id = $1', [targetId])).rowCount);
  const email = await emailOf(store, user);
  const me = linked && email ? await memberIn(store, targetId, email).catch(() => null) : null;
  if (!me) throw new AccessError('you are not a member of that project', 403);
  await store.withTenant(user.tenant_id, tx => audit(tx, `user:${user.id}`, 'project.switched_out', targetId, {}));
  const token = await createSession(store, targetId, me.id, key, ttlSec);
  await store.withTenant(targetId, tx => audit(tx, `user:${me.id}`, 'project.switched_in', user.tenant_id, {}));
  return { token, project: await projectInfo(store, targetId) };
}

/** A new project, linked to the current one (and to its linked projects), with the creator as its admin. */
export async function createProject(store, user, { name }, key, ttlSec = 12 * 3600) {
  allow(user, 'admin');
  const nm = String(name ?? '').trim();
  if (nm.length < 2 || nm.length > 80) throw new AccessError('give the project a name of 2 to 80 characters', 400);
  const slug = `${nm.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28) || 'project'}-${randomBytes(3).toString('hex')}`;
  const email = await emailOf(store, user);
  const from = await store.withTenant(user.tenant_id, async tx => ({
    settings: (await tx.query('select require_four_eyes, source_system_owner from dw.tenant_settings')).rows[0],
    linked: (await tx.query('select linked_tenant_id as id from dw.project_link')).rows.map(r => r.id) }));
  const id = await store.provisionTenant(slug, nm);
  const me = await addUser(store, id, { email, display_name: user.display_name, role: 'admin' });
  await store.withTenant(id, async tx => {
    if (from.settings) await tx.query('update dw.tenant_settings set require_four_eyes = $1, source_system_owner = $2', [from.settings.require_four_eyes, from.settings.source_system_owner]);
    await audit(tx, `user:${me.id}`, 'project.created', id, { name: nm, from: user.tenant_id });
  });
  // Link the new project with this one and with every project this one is linked to, both ways.
  for (const other of [user.tenant_id, ...from.linked]) {
    await store.withTenant(id, tx => tx.query('insert into dw.project_link (tenant_id, linked_tenant_id, created_by) values ($1, $2, $3) on conflict do nothing', [id, other, `user:${user.id}`]));
    await store.withTenant(other, tx => tx.query('insert into dw.project_link (tenant_id, linked_tenant_id, created_by) values ($1, $2, $3) on conflict do nothing', [other, id, `user:${user.id}`]));
  }
  return { token: await createSession(store, id, me.id, key, ttlSec), project: await projectInfo(store, id) };
}

/** Link two existing projects (administration, CLI). */
export async function linkProjects(store, a, b, by = 'cli') {
  for (const [x, y] of [[a, b], [b, a]]) await store.withTenant(x, async tx => {
    await tx.query('insert into dw.project_link (tenant_id, linked_tenant_id, created_by) values ($1, $2, $3) on conflict do nothing', [x, y, by]);
    await audit(tx, by, 'project.linked', y, {});
  });
}
export { projectInfo };
