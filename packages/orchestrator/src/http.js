// The web API the DataWiz screens call. JSON over HTTP; every request carries a signed session (Authorization: Bearer).
// The tenant and the person come from the verified session only.
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync, createWriteStream, createReadStream, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dataSheets } from '@datawiz/files-mcp/src/readers.js';
import { toCsv } from '@datawiz/hdl';
import { dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Sandbox, audit } from '@datawiz/core';
import { listTemplates, addTemplates, removeTemplate } from './templates.js';
import { AccessError, allow, verifyToken, loadUser, decideGate, endSession, revokeUser, listUsers, issueFor, addUser, createSession, listProjects, switchProject, createProject, projectInfo } from './access.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY = 1 << 20;
// Uploaded legacy files: the formats the file reader understands, up to 200 MB each, into a folder of the project's data root.
const UPLOAD_MAX = 200 * 1024 * 1024;
const FOLDER_RX = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,59}$/;
const FILE_RX = /^[^\\/:*?"<>|\x00-\x1f]{1,120}$/;
// The web app (apps/web): static files only. Strict policy: own scripts and styles, no inline code, no other hosts.
const WEB = fileURLToPath(new URL('../../../apps/web/', import.meta.url));
const STATIC = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/app.css': ['app.css', 'text/css'] };
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function body(req) {
  let n = 0; const parts = [];
  for await (const c of req) { n += c.length; if (n > MAX_BODY) throw new AccessError('request too large', 413); parts.push(c); }
  if (!n) return {};
  let v; try { v = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { throw new AccessError('body must be JSON', 400); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new AccessError('body must be a JSON object', 400);
  return v;
}

/**
 * deps: { store (TenantStore, app role), sessionKey, contextFor(user) → Promise<{ pipeline, copilot, oracle, storeTools }> }
 */
// localSignIn: { tenant_id, user_id } lets the person running DataWiz on their own computer sign in with one click
// (DATAWIZ_LOCAL_SIGNIN in .env.local; off when unset). Only for requests from this machine to its loopback address.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
export function createApi({ store, sessionKey, contextFor, log = () => {}, localSignIn = null, localSignInHours = 12, dataRoot = undefined }) {
  const routes = [
    ['GET', /^\/api\/me$/, 'read', async ({ user }) => ({ id: user.id, name: user.display_name, role: user.role, project: await projectInfo(store, user.tenant_id) })],
    // Projects: each its own Oracle instance, files and runs. Switching gives a session in the other project, for the same person.
    ['GET', /^\/api\/projects$/, 'read', async ({ user }) => listProjects(store, user)],
    ['POST', /^\/api\/projects$/, 'admin', async ({ user, b }) => createProject(store, user, { name: b.name }, sessionKey)],
    ['POST', /^\/api\/projects\/switch$/, 'read', async ({ user, b }) => switchProject(store, user, String(b.project_id ?? ''), sessionKey)],
    ['POST', /^\/api\/session\/end$/, 'read', async ({ user }) => endSession(store, user)],
    // Administration (admins only). The Oracle password passes through to oracle-hcm-mcp, which encrypts and stores it; it is never returned or logged.
    ['GET', /^\/api\/settings\/oracle$/, 'admin', async ({ ctx }) => ctx.oracle.call('connection_info', {})],
    ['PUT', /^\/api\/settings\/oracle$/, 'admin', async ({ ctx, user, b }) => ctx.oracle.call('save_connection', { pod_url: String(b.pod_url ?? '').trim(), environment: b.environment,
      username: String(b.username ?? ''), ...(b.password ? { secret: String(b.password) } : {}), actor: `user:${user.id}` })],
    ['POST', /^\/api\/settings\/oracle\/test$/, 'admin', async ({ ctx }) => ctx.oracle.call('test_connection', {})],
    ['GET', /^\/api\/settings\/hdl$/, 'admin', async ({ user }) => { const st = await store.getSettings(user.tenant_id); return { source_system_owner: st.source_system_owner, require_four_eyes: st.require_four_eyes }; }],
    ['PUT', /^\/api\/settings\/hdl$/, 'admin', async ({ user, b }) => {
      const owner = String(b.source_system_owner ?? '').trim().toUpperCase();
      if (!/^[A-Z0-9_]{1,30}$/.test(owner)) throw new AccessError('the source system owner is a lookup code: capitals, digits and _ only, up to 30', 400);
      return store.withTenant(user.tenant_id, async tx => {
        await tx.query('update dw.tenant_settings set source_system_owner = $1, updated_by = $2, updated_at = now()', [owner, `user:${user.id}`]);
        await audit(tx, `user:${user.id}`, 'settings.source_system_owner', user.tenant_id, { source_system_owner: owner });
        return { source_system_owner: owner };
      });
    }],
    // Business objects from Oracle HDL templates: everyone sees which objects the project can load; admins add and remove them.
    ['GET', /^\/api\/settings\/objects$/, 'read', async ({ user }) => listTemplates(store, user)],
    ['POST', /^\/api\/settings\/objects$/, 'admin', async ({ user, b }) => addTemplates(store, user, b)],
    ['DELETE', /^\/api\/settings\/objects$/, 'admin', async ({ user, q }) => removeTemplate(store, user, String(q.get('name') ?? ''))],
    ['GET', /^\/api\/users$/, 'admin', async ({ user }) => listUsers(store, user)],
    ['POST', /^\/api\/users$/, 'admin', async ({ user, b }) => {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(b.email ?? '')) || !String(b.display_name ?? '').trim()) throw new AccessError('a name and a valid email are needed', 400);
      try { return await addUser(store, user.tenant_id, { email: String(b.email), display_name: String(b.display_name).trim().slice(0, 120), role: b.role }); }
      catch (err) { if (err.code === '23505') throw new AccessError('someone with that email already exists', 409); if (/role must be/.test(err.message)) throw new AccessError(err.message, 400); throw err; }
    }],
    ['POST', /^\/api\/users\/([^/]+)\/token$/, 'admin', async ({ user, id }) => issueFor(store, user, id, sessionKey)],
    ['POST', /^\/api\/users\/([^/]+)\/revoke$/, 'admin', async ({ user, id, b }) => revokeUser(store, user, id, { disable: b.disable === true })],
    ['GET', /^\/api\/runs$/, 'read', async ({ ctx, q }) => { const s = (q.get('q') || '').trim().slice(0, 80); return ctx.storeTools.call('list_runs', s ? { limit: 100, q: s } : { limit: 50 }); }],
    ['POST', /^\/api\/runs$/, 'work', async ({ ctx, user, b }) => {
      if (!b.defer) return ctx.pipeline.start({ name: b.name, source_folder: b.source_folder });
      const r = await ctx.pipeline.create({ name: b.name, source_folder: b.source_folder });
      ctx.pipeline.note(r.run_id, `${user.display_name} started the migration from folder ${String(b.source_folder ?? '').slice(0, 60)}`);
      return r;
    }],
    // Live feed of the run's steps; waits up to 25 seconds for something new (long poll).
    ['GET', /^\/api\/runs\/([^/]+)\/live$/, 'read', async ({ ctx, id, q }) => ctx.live.since(id, Math.max(0, Number(q.get('since')) || 0), q.get('wait') ? 25000 : 0)],
    ['GET', /^\/api\/runs\/([^/]+)$/, 'read', async ({ ctx, id }) => ctx.storeTools.call('get_run_state', { run_id: id })],
    ['GET', /^\/api\/runs\/([^/]+)\/view$/, 'read', async ({ ctx, id }) => ctx.pipeline.view(id)],
    ['GET', /^\/api\/runs\/([^/]+)\/activity$/, 'read', async ({ ctx, id }) => ctx.pipeline.activity(id)],
    ['GET', /^\/api\/runs\/([^/]+)\/rows$/, 'work', async ({ ctx, id, q }) => {
      const path = q.get('path') ?? '';
      if (!(await ctx.pipeline.runPath(id, path))) throw Object.assign(new Error('not found: that file is not part of this run'), { status: 404 });
      const records = String(q.get('records') ?? '').split(',').map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 100);
      return ctx.files.call('sample_rows', { path, offset: Math.max(0, Number(q.get('offset') ?? 0) || 0), n: Math.min(100, Math.max(1, Number(q.get('n') ?? 25) || 25)), ...(records.length ? { records } : {}) });
    }],
    // Where legacy files go on this machine, and the folders there (files under work/ are DataWiz's own copies).
    ['GET', /^\/api\/workspace$/, 'work', async ({ ctx, user }) => {
      const files = await ctx.files.call('list_folder', {});
      const folders = {};
      for (const f of files) {
        const top = f.path.includes('/') ? f.path.split('/')[0] : '.';
        if (top === 'work' || top === '.') continue;
        const fo = (folders[top] ||= { folder: top, files: 0, supported: 0, items: [] });
        fo.files++;
        if (f.supported) fo.supported++;
        if (fo.items.length < 200) fo.items.push({ name: f.path.slice(top.length + 1), size_bytes: f.size_bytes, supported: f.supported });
      }
      return { path: new Sandbox(user.tenant_id).root, folders: Object.values(folders) };
    }],
    ['GET', /^\/api\/catalog$/, 'read', async ({ ctx, q }) => ctx.files.call('hdl_catalog', q.get('object') ? { object: q.get('object') } : {})],
    ['POST', /^\/api\/runs\/([^/]+)\/continue$/, 'work', async ({ ctx, id }) => ctx.pipeline.step(id)],
    ['POST', /^\/api\/runs\/([^/]+)\/fixes$/, 'work', async ({ ctx, user, id, b }) => { const r = await ctx.pipeline.chooseFixes(id, b); ctx.pipeline.note(id, `${user.display_name} applied a fix round`); return r; }],
    ['POST', /^\/api\/runs\/([^/]+)\/recheck$/, 'work', async ({ ctx, user, id }) => { const r = await ctx.pipeline.recheck(id); ctx.pipeline.note(id, `${user.display_name} had the files checked again`); return r; }],
    ['PUT', /^\/api\/runs\/([^/]+)\/scope$/, 'work', async ({ ctx, user, id, b }) => { const r = await ctx.pipeline.setScope(id, b.objects); ctx.pipeline.note(id, `${user.display_name} changed the scope`); return r; }],
    ['POST', /^\/api\/runs\/([^/]+)\/cancel$/, 'approve', async ({ ctx, user, id, b }) => {
      const reason = String(b.reason ?? '').trim();
      if (reason.length < 3) throw new AccessError('say why the migration is stopped', 400);
      const r = await ctx.pipeline.withLease(id, () => ctx.storeTools.call('cancel_run', { run_id: id, reason: reason.slice(0, 300) }));
      ctx.pipeline.note(id, `${user.display_name} stopped this migration: ${reason.slice(0, 120)}`);
      return r;
    }],
    ['POST', /^\/api\/runs\/([^/]+)\/rewind$/, 'approve', async ({ ctx, user, id, b }) => { const r = await ctx.pipeline.rewind(id, b.to, b.reason); ctx.pipeline.note(id, `${user.display_name} sent the run back to ${r.to}`); return r; }],
    ['PUT', /^\/api\/runs\/([^/]+)\/mappings$/, 'work', async ({ ctx, user, id, b }) => { const r = await ctx.pipeline.saveMappings(id, b); ctx.pipeline.note(id, `${user.display_name} edited the ${String(b.object_name ?? '').slice(0, 40)} mapping`); return r; }],
    ['POST', /^\/api\/runs\/([^/]+)\/approvals$/, 'approve', async ({ ctx, user, id, b }) => {
      const r = await ctx.pipeline.withLease(id, () => decideGate(store, user, { run_id: id, gate: b.gate, decision: b.decision, comment: b.comment, expected_sha256: b.expected_sha256 }));
      ctx.pipeline.note(id, `${user.display_name} ${b.decision === 'approved' ? 'approved' : 'rejected'} the ${String(b.gate ?? '').slice(0, 20)}`);
      return r;
    }],
    // Load errors: proposed corrections (looked up read-only in Oracle), and a correction run with the values a person chose.
    ['GET', /^\/api\/runs\/([^/]+)\/resolution$/, 'work', async ({ ctx, id }) => ctx.pipeline.resolution(id)],
    ['POST', /^\/api\/runs\/([^/]+)\/corrections$/, 'work', async ({ ctx, user, id, b }) => {
      const changes = Array.isArray(b.changes) ? b.changes.map(c => ({ object: String(c.object ?? ''), attribute: String(c.attribute ?? ''), value: String(c.value ?? '').trim(),
        keys: Array.isArray(c.keys) ? c.keys.map(String) : [] })).filter(c => c.value && c.keys.length) : [];
      const drop_fields = Array.isArray(b.drop_fields) ? b.drop_fields.map(d => ({ object: String(d.object ?? ''), fields: Array.isArray(d.fields) ? d.fields.map(String).slice(0, 50) : [] })).filter(d => d.object && d.fields.length).slice(0, 20) : [];
      if (!changes.length && !drop_fields.length) throw new AccessError('choose at least one correction with a value', 400);
      return ctx.pipeline.correct(id, changes, user.display_name, { drop_fields });
    }],
    ['GET', /^\/api\/runs\/([^/]+)\/progress$/, 'read', async ({ ctx, id }) => ctx.oracle.call('get_status', { run_id: id })],
    ['GET', /^\/api\/runs\/([^/]+)\/results$/, 'read', async ({ ctx, id, q }) => ctx.oracle.call('get_results', { run_id: id,
      ...(q.get('object_name') ? { object_name: q.get('object_name') } : {}), ...(q.get('status') ? { status: q.get('status') } : {}),
      limit: Number(q.get('limit') ?? 100), offset: Number(q.get('offset') ?? 0) })],
    ['POST', /^\/api\/copilot$/, 'read', async ({ ctx, user, b }) => ctx.copilot.chat(user, { conversation_id: b.conversation_id, run_id: b.run_id, message: String(b.message ?? '').slice(0, 8000) })]
  ];

  return async function handle(req, res) {
    const send = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify(data));
    };
    try {
      const url = new URL(req.url, 'http://local');
      if (req.method === 'GET' && STATIC[url.pathname] && existsSync(WEB + STATIC[url.pathname][0])) {
        res.writeHead(200, { 'content-type': `${STATIC[url.pathname][1]}; charset=utf-8`, 'content-security-policy': CSP, 'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer', 'cache-control': 'no-cache' });
        return res.end(readFileSync(WEB + STATIC[url.pathname][0]));
      }
      if (url.pathname === '/api/session/local') {
        // Same machine only: a loopback peer, a loopback Host (no DNS rebinding) and, to sign in, a custom header that a
        // page on another site cannot send without a CORS preflight, which this server never grants.
        const port = req.socket.localPort, hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
        const local = localSignIn && LOOPBACK.has(req.socket.remoteAddress) && hosts.includes(req.headers.host)
          && (!req.headers.origin || hosts.some(h => req.headers.origin === `http://${h}`));
        const person = local ? await store.withTenant(localSignIn.tenant_id, async tx => (await tx.query(
          'select id, display_name from dw.app_user where id = $1 and disabled_at is null', [localSignIn.user_id])).rows[0]) : null;
        if (req.method === 'GET') return send(200, person ? { available: true, name: person.display_name } : { available: false });
        if (req.method !== 'POST' || !person || req.headers['x-datawiz-local'] !== '1') throw new AccessError('one-click sign-in works only on the computer running DataWiz', 403);
        const token = await createSession(store, localSignIn.tenant_id, person.id, sessionKey, localSignInHours * 3600);
        await store.withTenant(localSignIn.tenant_id, tx => audit(tx, `user:${person.id}`, 'session.local_signin', person.id, { hours: localSignInHours }));
        return send(200, { token, name: person.display_name, expires_in_hours: localSignInHours });
      }
      const zipm = /^\/api\/runs\/([0-9a-f-]{36})\/hdl\.zip$/i.exec(url.pathname);
      if (zipm && req.method === 'GET') {
        // The run's current HDL zip, exactly as approved or sent (it holds the migrated records, so only people who work on runs).
        const user = await loadUser(store, verifyToken((req.headers.authorization || '').replace(/^Bearer\s+/i, ''), sessionKey));
        allow(user, 'work');
        const row = await store.withTenant(user.tenant_id, async tx => (await tx.query("select storage_path, file_name, sha256 from dw.hdl_file where run_id = $1 and object_name = '(zip)' and superseded_at is null order by created_at desc limit 1", [zipm[1]])).rows[0]);
        if (!row) throw new AccessError('no HDL file has been built for this migration yet', 404);
        const abs = new Sandbox(user.tenant_id, dataRoot).resolve(row.storage_path);
        await store.withTenant(user.tenant_id, tx => audit(tx, `user:${user.id}`, 'hdl.downloaded', zipm[1], { file: row.file_name, sha256: row.sha256 }));
        res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${row.file_name.replace(/[^A-Za-z0-9._-]/g, '_')}"`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        return res.end(readFileSync(abs));
      }
      if (url.pathname === '/api/files' && req.method === 'DELETE') {
        // Take a file back out of an upload set, while no migration has used that set yet.
        const user = await loadUser(store, verifyToken((req.headers.authorization || '').replace(/^Bearer\s+/i, ''), sessionKey));
        allow(user, 'work');
        const folder = String(url.searchParams.get('folder') ?? '').trim(), name = String(url.searchParams.get('name') ?? '').trim();
        if (!FOLDER_RX.test(folder) || /^work$/i.test(folder) || !FILE_RX.test(name) || name.startsWith('.')) throw new AccessError('that file cannot be removed', 400);
        const used = await store.withTenant(user.tenant_id, async tx => (await tx.query('select 1 from dw.migration_run where source_folder = $1 limit 1', [folder])).rowCount);
        if (used) throw new AccessError('a migration already used these files, so they are kept for its record; start a new set instead', 409);
        const box = new Sandbox(user.tenant_id);
        const dest = box.resolve(`${folder}/${name}`, { mustExist: false });
        if (!existsSync(dest)) return send(200, { removed: false });
        try { rmSync(dest); } catch (err) {
          if (['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw new AccessError(`${name} is open in another program (for example Excel); close it and try again`, 423);
          throw err;
        }
        await store.withTenant(user.tenant_id, tx => audit(tx, `user:${user.id}`, 'file.removed', `${folder}/${name}`, {}));
        return send(200, { removed: true });
      }
      if (url.pathname === '/api/files' && req.method === 'POST') {
        // Upload one legacy file (raw body) into a folder of the project's data root. The original is kept as sent.
        const user = await loadUser(store, verifyToken((req.headers.authorization || '').replace(/^Bearer\s+/i, ''), sessionKey));
        allow(user, 'work');
        const folder = String(url.searchParams.get('folder') ?? '').trim(), name = String(url.searchParams.get('name') ?? '').trim();
        if (!FOLDER_RX.test(folder) || /^work$/i.test(folder)) throw new AccessError('folder names use letters, digits, spaces, - and _ (up to 60), and "work" is reserved', 400);
        if (!FILE_RX.test(name) || name.startsWith('.') || name.startsWith('~$')) throw new AccessError('that file name cannot be used', 400);
        // Any file is accepted; files the reader cannot use are kept and shown as skipped, with the reason.
        const declared = Number(req.headers['content-length'] || 0);
        if (declared > UPLOAD_MAX) throw new AccessError('files can be up to 200 MB each', 413);
        const box = new Sandbox(user.tenant_id);
        mkdirSync(box.resolve(folder, { mustExist: false }), { recursive: true });
        const dest = box.resolve(`${folder}/${name}`, { mustExist: false });
        // Written under a hidden temporary name first (folder listings skip dot files), then moved into place.
        const part = join(dirname(dest), `.${name}.${randomBytes(4).toString('hex')}.part`);
        const hash = createHash('sha256');
        let n = 0;
        const out = createWriteStream(part);
        try {
          for await (const c of req) {
            n += c.length;
            if (n > UPLOAD_MAX) throw new AccessError('files can be up to 200 MB each', 413);
            hash.update(c);
            if (!out.write(c)) await new Promise((resolve, reject) => { out.once('drain', resolve); out.once('error', reject); });
          }
          // Wait until the file is closed, not just flushed: Windows will not move a file that is still open.
          await new Promise((resolve, reject) => { out.once('close', resolve); out.once('error', reject); out.end(); });
        } catch (err) {
          out.destroy(); rmSync(part, { force: true });
          if (err.status === 413) req.destroy();
          if (err instanceof AccessError) throw err;
          log(err);
          throw new AccessError('the upload was interrupted before the whole file arrived; try again', 400);
        }
        if (!n) { rmSync(part, { force: true }); throw new AccessError('the file is empty', 400); }
        const sha256 = hash.digest('hex');
        const existing = existsSync(dest) ? await new Promise(resolve => {
          const h = createHash('sha256');
          createReadStream(dest).on('data', c => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', () => resolve(null));
        }) : null;
        let replaced = false;
        if (existing === sha256) rmSync(part, { force: true }); // the same file is already there: nothing to replace
        else {
          // Antivirus or a sync tool may hold a new file for a moment, so try a few times before giving up.
          for (let i = 0; ; i++) {
            try { renameSync(part, dest); replaced = existing !== null; break; } catch (err) {
              if (['EPERM', 'EBUSY', 'EACCES'].includes(err.code) && i < 5) { await new Promise(r => setTimeout(r, 120 * 2 ** i)); continue; }
              rmSync(part, { force: true });
              if (existsSync(dest)) throw new AccessError(`${name} is already in ${folder} and is open in another program (for example Excel), so it cannot be replaced. Close it there and upload again, or rename your file and upload it under the new name.`, 423);
              log(err);
              throw new AccessError(`${name} could not be saved; try again`, 500);
            }
          }
        }
        // A workbook with several data sheets: each sheet is also saved as its own CSV next to it, so each is recognised
        // as its own business object. The workbook itself is kept as sent.
        const split = [];
        if (/\.(xlsx|xlsm)$/i.test(name)) {
          try {
            for (const sh of await dataSheets(dest)) {
              const out = `${name.replace(/\.(xlsx|xlsm)$/i, '')} - ${sh.name.replace(/[^A-Za-z0-9 _-]/g, '_').slice(0, 60)}.csv`;
              writeFileSync(join(dirname(dest), out), toCsv({ columns: sh.columns, rows: sh.rows }), 'utf8');
              split.push({ name: out, rows: sh.rows.length });
            }
            // Even one data sheet is kept as its own file when the workbook has other sheets (guidance, HDL output), so those are never read.
          } catch (err) { log(err); split.length = 0; }
        }
        await store.withTenant(user.tenant_id, tx => audit(tx, `user:${user.id}`, 'file.uploaded', `${folder}/${name}`, { bytes: n, sha256, replaced, unchanged: existing === sha256, sheets: split.map(x => x.name) }));
        return send(200, { folder, name, size_bytes: n, sha256, replaced, unchanged: existing === sha256, ...(split.length ? { split } : {}) });
      }
      const route = routes.find(([m, rx]) => m === req.method && rx.test(url.pathname));
      if (!route) return send(404, { error: 'not found' });
      const [, rx, need, fn] = route;
      const id = url.pathname.match(rx)[1];
      if (id !== undefined && !UUID.test(id)) throw new AccessError('run id must be a UUID', 400);
      const claims = verifyToken((req.headers.authorization || '').replace(/^Bearer\s+/i, ''), sessionKey);
      const user = await loadUser(store, claims);
      allow(user, need);
      const b = ['POST', 'PUT'].includes(req.method) ? await body(req) : {};
      const ctx = await contextFor(user);
      send(200, await fn({ user, ctx, id, b, q: url.searchParams }));
    } catch (err) {
      // Database errors: rule violations (triggers, constraints) are shown; anything else is logged and kept internal.
      const db = typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code) && err.severity;
      const rule = db && (/^23/.test(err.code) || err.code === 'P0001');
      const fsErr = !err.status && typeof err.syscall === 'string';
      const status = err.status ?? (err.issues ? 400 : rule ? 409 : db || fsErr ? 500 : /not found/i.test(err.message) ? 404 : 422);
      if (status >= 500) log(err);
      send(status, { error: status === 500 && !(err instanceof AccessError) ? (fsErr ? 'a file could not be read or written; try again' : 'internal error') : err.issues ? `invalid input: ${err.issues.map(i => `${i.path.join('.')} ${i.message}`).join('; ')}` : err.message });
    }
  };
}

export const listen = (handler, port = 0, host = '127.0.0.1') => new Promise(r => { const s = createServer(handler).listen(port, host, () => r(s)); });
