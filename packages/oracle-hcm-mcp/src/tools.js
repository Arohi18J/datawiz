// oracle-hcm-mcp tools. The only component that decrypts Oracle credentials (DB role datawiz_oracle).
// Submission is refused unless a person approved the submit gate for exactly the zip on disk, and that zip is
// the run's current HDL output (checked here and again by a database trigger).
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Sandbox, audit } from '@datawiz/core';
import { unzip, readDat } from '@datawiz/hdl';
import { OracleClient, OracleError, maskMessage, resolveBase } from './client.js';
import { lookupReference, REFERENCE_KINDS } from './reference.js';

export { maskMessage };
const TERMINAL = new Set(['completed', 'completed_with_errors', 'failed', 'stopped']);
const RANK = { uploading: 0, submitted: 1, importing: 2, loading: 3, completed: 4, completed_with_errors: 4, failed: 4, stopped: 4 };
const STUCK_MS = 15 * 60 * 1000; // an 'uploading' row older than this is a crashed attempt, not one in flight
const uuid = z.uuid();

/**
 * deps: { store (TenantStore on the oracle role), tenantId, dataRoot?, clientFactory?(conn) → OracleClient-like, pollWaitMs? }
 */
export function createOracleTools(deps) {
  const { store, tenantId } = deps;
  const sandbox = new Sandbox(tenantId, deps.dataRoot);
  const tx = fn => store.withTenant(tenantId, fn);
  const makeClient = deps.clientFactory || (c => new OracleClient(c));

  async function connection() {
    return tx(async t => {
      const r = (await t.query('select pod_url, environment, auth_type, username_enc, secret_enc from dw.oracle_connection')).rows[0];
      if (!r) throw new OracleError('no Oracle pod is configured for this tenant; a person must set it up');
      if (r.auth_type !== 'basic') throw new OracleError(`auth type ${r.auth_type} is not supported yet`);
      return { podUrl: r.pod_url, environment: r.environment,
        username: r.username_enc && await t.dec('oracle_connection.username', r.username_enc), secret: r.secret_enc && await t.dec('oracle_connection.secret', r.secret_enc) };
    });
  }
  const transportOf = (client, name) => (name === 'soap' ? client.soap : client.rest);
  const allowRawPii = async () => (await store.getSettings(tenantId))?.allow_raw_pii_to_llm === true;

  async function latestSubmission(t, runId) {
    const s = (await t.query('select * from dw.data_set_submission where run_id = $1 order by submitted_at desc, id desc limit 1', [runId])).rows[0];
    if (!s) throw new Error('nothing has been submitted for this run');
    return s;
  }
  // What was sent, per Oracle object: the record keys and which key each line belongs to.
  function readZip(storagePath, sha) {
    const buf = readFileSync(sandbox.resolve(storagePath));
    if (createHash('sha256').update(buf).digest('hex') !== sha) throw new Error('the HDL zip on disk does not match the approved file; it may have been changed');
    return { buf, dats: unzip(buf).filter(e => /\.dat$/i.test(e.name)).map(e => ({ file: e.name, ...readDat(e.data.toString('utf8')) })).filter(d => d.object) };
  }
  async function currentZipFor(t, runId, sha) {
    const z = (await t.query("select storage_path, sha256 from dw.hdl_file where run_id = $1 and object_name = '(zip)' and sha256 = $2 order by created_at desc limit 1", [runId, sha])).rows[0];
    if (!z) throw new Error('the submitted HDL zip is no longer recorded for this run, so record results cannot be matched');
    return z;
  }
  // Oracle may name an object differently from our first METADATA component; fall back to the file name.
  const matchName = (o, names) => (names.includes(o.name) ? o.name : o.file && names.includes(o.file.replace(/\.dat$/i, '')) ? o.file.replace(/\.dat$/i, '') : o.name);

  async function poll(runId) {
    const s = await tx(t => latestSubmission(t, runId));
    if (!s.request_id) return s;
    let refresh = false;
    if (TERMINAL.has(s.status)) {
      // A finished load whose counts do not add up (saved before this pod's field names were known, or rejected lines counted as records) is re-read once.
      const c = await tx(async t => ({
        ...(await t.query('select coalesce(sum(total),0)::int tot, coalesce(sum(loaded + failed),0)::int done from dw.bo_status where submission_id = $1', [s.id])).rows[0],
        again: (await t.query("select 1 from dw.audit_log where action = 'oracle.counts_refreshed' and target = $1", [s.id])).rowCount > 0 }));
      if (!(c.tot > 0 && c.done !== c.tot && !c.again)) return s;
      refresh = true;
    }
    let st;
    try { st = await transportOf(makeClient(await connection()), s.transport).status(s.request_id); }
    catch (err) {
      // A live pod can answer 404 for a few seconds after createFileDataSet, before the data set is visible: still queued.
      if (err.status === 404 && Date.now() - new Date(s.submitted_at).getTime() < 5 * 60 * 1000) return s;
      throw err;
    }
    return tx(async t => {
      const names = (await t.query('select object_name from dw.bo_status where submission_id = $1', [s.id])).rows.map(r => r.object_name);
      const next = st.state && RANK[st.state] >= RANK[s.status] ? st.state : s.status; // never move backwards; unknown codes keep the state
      for (const o of st.objects) {
        const phase = TERMINAL.has(next) ? 'done' : o.loaded + o.failed > 0 ? 'loading' : o.imported > 0 ? 'importing' : 'queued';
        // total stays what we sent (counted at submit); Oracle's own unit of count can differ.
        await t.query(`insert into dw.bo_status (submission_id, tenant_id, object_name, total, imported, loaded, failed, phase) values ($1,$2,$3,$4,$5,$6,$7,$8)
          on conflict (submission_id, object_name) do update set imported = excluded.imported, loaded = excluded.loaded,
          failed = excluded.failed, phase = excluded.phase, updated_at = now()`, [s.id, tenantId, matchName(o, names), o.total, o.imported, o.loaded, o.failed, phase]);
      }
      if (refresh) await audit(t, 'oracle-hcm-mcp', 'oracle.counts_refreshed', s.id, { request_id: s.request_id });
      if (next !== s.status) {
        await t.query(`update dw.data_set_submission set status = $2, finished_at = case when $3 then now() else finished_at end where id = $1`, [s.id, next, TERMINAL.has(next)]);
        if (TERMINAL.has(next)) await audit(t, 'oracle-hcm-mcp', `oracle.${next}`, s.id, { request_id: s.request_id });
      }
      return { ...s, status: next, oracle_status: st.oracle_status };
    });
  }

  async function progress(runId) {
    return tx(async t => {
      const s = await latestSubmission(t, runId);
      const bos = (await t.query('select object_name, total, imported, loaded, failed, phase from dw.bo_status where submission_id = $1', [s.id])).rows
        .map(b => ({ object: b.object_name, total: +b.total, loaded: +b.loaded, failed: +b.failed, remaining: Math.max(0, +b.total - +b.loaded - +b.failed),
          percent: +b.total ? Math.round(((+b.loaded + +b.failed) / +b.total) * 100) : 100, phase: b.phase }));
      const tot = bos.reduce((a, b) => ({ total: a.total + b.total, done: a.done + b.loaded + b.failed }), { total: 0, done: 0 });
      return { submission_id: s.id, transport: s.transport, request_id: s.request_id, status: s.status, finished: TERMINAL.has(s.status),
        percent: tot.total ? Math.round((tot.done / tot.total) * 100) : 0, objects: bos };
    });
  }

  return {
    connection_info: {
      description: 'Describe the tenant\'s Oracle connection: pod URL, environment, user name, when it was last verified. The password is never returned.',
      input: {},
      run: async () => tx(async t => {
        const r = (await t.query('select pod_url, environment, username_enc, verified_at, release, updated_at from dw.oracle_connection')).rows[0];
        if (!r) return { configured: false };
        return { configured: true, pod_url: r.pod_url, environment: r.environment, username: r.username_enc ? await t.dec('oracle_connection.username', r.username_enc) : null,
          password_set: true, verified_at: r.verified_at, release: r.release, updated_at: r.updated_at };
      })
    },

    save_connection: {
      description: 'Store the tenant\'s Oracle pod URL and integration user, encrypted with the tenant key. Called only from the admin settings screen, never by an agent. Leave secret out to keep the stored password.',
      input: { pod_url: z.string().url().max(300), environment: z.enum(['test', 'production']), username: z.string().trim().min(1).max(200), secret: z.string().min(1).max(500).optional(), actor: z.string().max(120) },
      run: async a => {
        resolveBase(a.pod_url, process.env, a.environment); // https on an Oracle Cloud host (or the local mock), before anything is stored
        return tx(async t => {
          let secretEnc;
          if (a.secret) secretEnc = await t.enc('oracle_connection.secret', a.secret);
          else {
            const cur = (await t.query('select pod_url, secret_enc from dw.oracle_connection')).rows[0];
            if (!cur?.secret_enc) throw new OracleError('enter the password: none is stored yet');
            // A stored password is never sent to a different pod than the one it was entered for.
            if (new URL(cur.pod_url).hostname.toLowerCase() !== new URL(a.pod_url).hostname.toLowerCase()) throw new OracleError('the pod address changed: enter the password again');
            secretEnc = cur.secret_enc;
          }
          await t.query('select dw.set_oracle_connection($1,$2,$3,$4,$5)', [a.pod_url, a.environment, 'basic', await t.enc('oracle_connection.username', a.username), secretEnc]);
          await audit(t, a.actor, 'oracle.connection_set', new URL(a.pod_url).hostname, { environment: a.environment, password_changed: !!a.secret });
          return { saved: true, pod_url: a.pod_url, environment: a.environment };
        });
      }
    },

    test_connection: {
      description: 'Check that the tenant\'s Oracle pod answers with the stored integration user (REST). Returns the pod URL and environment; credentials are never returned.',
      input: {},
      run: async () => {
        const c = await connection();
        await makeClient(c).ping();
        await tx(t => t.query('update dw.oracle_connection set verified_at = now()'));
        return { ok: true, pod_url: c.podUrl, environment: c.environment };
      }
    },

    lookup_reference: {
      description: 'Read-only: look up reference values on the tenant\'s Oracle pod (locations, jobs, grades, departments, positions, business units, legal employers, reference data sets), by code or as a list. Used to resolve load errors. Never writes to Oracle.',
      input: { kind: z.enum(REFERENCE_KINDS), value: z.string().max(240).optional(), set: z.string().max(80).optional(), limit: z.number().int().min(1).max(200).default(25), offset: z.number().int().min(0).max(5000).default(0) },
      run: async a => {
        const client = makeClient(await connection());
        try { return await lookupReference(p => client.getReference(p), a.kind, a.value, a.limit, a.set ?? null, a.offset ?? 0); }
        catch (err) {
          if (err.status === 404) return { kind: a.kind, items: [], unavailable: true, message: `this pod does not offer the ${a.kind} lookup` };
          if (err.status === 401 || err.status === 403) return { kind: a.kind, items: [], unavailable: true, message: `the integration user may not read ${a.kind} values (${err.status})` };
          throw err;
        }
      }
    },

    submit_hdl: {
      description: 'Upload the run\'s approved HDL zip to Oracle and start Import and Load (REST; falls back to SOAP/UCM if the REST resource is not available). Refused unless a person approved the submit gate for exactly this zip. Calling it again for the same approval returns the existing submission.',
      input: { run_id: uuid },
      run: async a => {
        const prep = await tx(async t => {
          const zipRow = (await t.query("select file_name, sha256, storage_path from dw.hdl_file where run_id = $1 and object_name = '(zip)' and superseded_at is null order by created_at desc limit 1", [a.run_id])).rows[0];
          if (!zipRow) throw new Error('no HDL zip has been written for this run');
          const ap = (await t.query("select id, decision, artifact_sha256 from dw.approval where run_id = $1 and gate = 'submit' order by created_at desc, id desc limit 1", [a.run_id])).rows[0];
          if (!ap || ap.decision !== 'approved') throw new Error('the submit gate is not approved; a person must approve the submission');
          if (ap.artifact_sha256 !== zipRow.sha256) throw new Error('the submit approval is for a different zip; a person must approve the current one');
          const prev = (await t.query("select id, status, request_id, transport, submitted_at from dw.data_set_submission where approval_id = $1 and status <> 'failed' order by submitted_at desc limit 1", [ap.id])).rows[0];
          const unanswered = (await t.query(`select s.id, s.transport, s.content_id from dw.data_set_submission s where s.approval_id = $1 and s.status = 'failed' and s.request_id is null and s.content_id is not null
            and exists (select 1 from dw.audit_log l where l.target = s.id::text and l.action = 'oracle.submit_failed' and (l.detail->>'unanswered')::boolean) order by s.submitted_at desc limit 1`, [ap.id])).rows[0];
          return { zipRow, ap, prev, unanswered };
        });
        const conn = await connection();
        const client = makeClient(conn);
        if (prep.prev) {
          // A row stuck in 'uploading' long after its start is a crashed attempt: retire it and submit again.
          if (prep.prev.status === 'uploading' && Date.now() - new Date(prep.prev.submitted_at).getTime() > STUCK_MS)
            await tx(async t => { await t.query("update dw.data_set_submission set status = 'failed', finished_at = now() where id = $1", [prep.prev.id]);
              await audit(t, 'oracle-hcm-mcp', 'oracle.abandoned', prep.prev.id, {}); });
          else return { already_submitted: true, submission_id: prep.prev.id, request_id: prep.prev.request_id, transport: prep.prev.transport, status: prep.prev.status };
        }
        // An earlier attempt whose createFileDataSet got no answer may have started a load after all: resume it, never load twice.
        if (prep.unanswered) {
          const found = await transportOf(client, prep.unanswered.transport).findByContent(prep.unanswered.content_id);
          if (found) {
            await tx(async t => { await t.query("update dw.data_set_submission set status = 'submitted', request_id = $2, finished_at = null where id = $1", [prep.unanswered.id, found]);
              await audit(t, 'oracle-hcm-mcp', 'oracle.resumed', prep.unanswered.id, { request_id: found }); });
            return { resumed: true, submission_id: prep.unanswered.id, request_id: found, transport: prep.unanswered.transport, status: 'submitted' };
          }
        }
        const { buf, dats } = readZip(prep.zipRow.storage_path, prep.zipRow.sha256);
        // The row goes in first: the database trigger checks approval, zip and production flag before anything is sent,
        // and the unique index lets only one concurrent call through.
        let sub;
        try {
          sub = await tx(async t => {
            const id = (await t.query("insert into dw.data_set_submission (tenant_id, run_id, approval_id, transport, zip_sha256) values ($1,$2,$3,'rest',$4) returning id",
              [tenantId, a.run_id, prep.ap.id, prep.zipRow.sha256])).rows[0].id;
            for (const d of dats) await t.query('insert into dw.bo_status (submission_id, tenant_id, object_name, total) values ($1,$2,$3,$4) on conflict do nothing', [id, tenantId, d.object, d.roots.length]);
            await audit(t, 'oracle-hcm-mcp', 'oracle.submitting', id, { run_id: a.run_id, zip_sha256: prep.zipRow.sha256, pod: conn.podUrl, environment: conn.environment });
            return id;
          });
        } catch (err) {
          if (err.code !== '23505') throw err;
          return { already_submitted: true, message: 'another submission for this approval is in progress' };
        }
        let transport = 'rest', contentId, requestId, stage = 'upload';
        const viaSoap = async restErr => {
          transport = 'soap'; stage = 'upload';
          try { contentId = await client.soap.upload(buf, prep.zipRow.file_name); stage = 'create'; requestId = await client.soap.createDataSet(contentId); }
          catch (err) { throw new OracleError(`REST: ${restErr.message}; SOAP: ${err.message}`, { ambiguous: err.ambiguous && stage === 'create' }); }
        };
        try {
          try {
            contentId = await client.rest.upload(buf, prep.zipRow.file_name);
            stage = 'create';
            requestId = await client.rest.createDataSet(contentId);
          } catch (err) {
            if (!(err instanceof OracleError && err.fallback)) throw err;
            await viaSoap(err); // REST resource missing or not permitted (e.g. the 25A REST privilege): use UCM + HCMDataLoader
          }
        } catch (err) {
          const unanswered = err.ambiguous && stage === 'create';
          await tx(async t => { await t.query("update dw.data_set_submission set status = 'failed', transport = $2, content_id = $3, finished_at = now() where id = $1", [sub, transport, contentId ?? null]);
            await audit(t, 'oracle-hcm-mcp', 'oracle.submit_failed', sub, { error: err.message, unanswered }); });
          if (unanswered) throw new OracleError(`${err.message}. Oracle did not answer whether the load started; calling submit_hdl again checks that before sending anything.`);
          throw err;
        }
        await tx(async t => { await t.query("update dw.data_set_submission set status = 'submitted', transport = $2, content_id = $3, request_id = $4 where id = $1", [sub, transport, contentId, requestId]);
          await audit(t, 'oracle-hcm-mcp', 'oracle.submitted', sub, { transport, content_id: contentId, request_id: requestId }); });
        return { submission_id: sub, transport, content_id: contentId, request_id: requestId, status: 'submitted', objects: dats.map(d => ({ object: d.object, records: d.roots.length })) };
      }
    },

    load_messages: {
      description: 'Read-only: the error messages Oracle gave for the run\'s latest load, per file, with the file line when Oracle names one. Personal values in the text are masked. Used to explain failures Oracle does not tie to records.',
      input: { run_id: uuid, limit: z.number().int().min(1).max(1000).default(300) },
      run: async a => {
        const s = await tx(t => latestSubmission(t, a.run_id));
        if (!s?.request_id) return { messages: [] };
        const client = makeClient(await connection()), tp = transportOf(client, s.transport);
        const st = await tp.status(s.request_id), out = [];
        for (const o of st.objects || []) {
          if (!o.id) continue;
          for (const m of await tp.messages(s.request_id, o.id, a.limit)) {
            if (m.type && !/ERROR/i.test(m.type)) continue;
            out.push({ object: String(o.file || o.name || '').replace(/\.dat$/i, ''), line: m.line ?? null, source_system_id: m.source_system_id ?? null, text: maskMessage(m.text) });
            if (out.length >= a.limit) break;
          }
        }
        return { messages: out };
      }
    },

    describe_load: {
      description: 'Read-only diagnostic: field names, status codes, counts and child links of the latest data set for a run, as this pod returns them. No record values.',
      input: { run_id: uuid },
      run: async a => {
        const sub = await tx(t => latestSubmission(t, a.run_id));
        const client = makeClient(await connection());
        return client.rest.describe(sub.request_id);
      }
    },

    get_status: {
      description: 'Ask Oracle how the run\'s latest submission is going and return progress per business object: total, loaded, failed, remaining and percent. Call it again until finished is true.',
      input: { run_id: uuid },
      run: async a => { const p = await poll(a.run_id); return { ...(await progress(a.run_id)), oracle_status: p.oracle_status ?? null }; }
    },

    get_results: {
      description: 'After the load finishes: success and error counts per business object, and records with their Oracle messages (personal values in messages are hidden unless the tenant allows raw PII). Filter by object and status (failed or loaded).',
      input: { run_id: uuid, object_name: z.string().optional(), status: z.enum(['failed', 'loaded']).optional(), limit: z.number().int().min(1).max(500).default(100), offset: z.number().int().min(0).default(0) },
      run: async a => {
        const s = await poll(a.run_id);
        if (!TERMINAL.has(s.status)) return { finished: false, status: s.status, message: 'the load is still running; check get_status' };
        await collect(s);
        const raw = await allowRawPii();
        return tx(async t => {
          const summary = (await t.query(`select b.object_name, b.total, b.loaded, b.failed,
              (select count(*)::int from dw.record_result r where r.submission_id = b.submission_id and r.object_name = b.object_name) detailed
            from dw.bo_status b where b.submission_id = $1 order by b.object_name`, [s.id])).rows
            .map(b => ({ object: b.object_name, total: +b.total, loaded: +b.loaded, failed: +b.failed, record_detail: b.detailed > 0 }));
          const rows = (await t.query(`select object_name, source_key, status, message_enc from dw.record_result where submission_id = $1
              and ($2::text is null or object_name = $2) and ($3::text is null or status = $3) order by status, object_name, source_key limit $4 offset $5`,
            [s.id, a.object_name ?? null, a.status ?? null, a.limit, a.offset])).rows;
          const records = [];
          for (const r of rows) {
            const msg = r.message_enc ? await t.dec(`record_result.message:${s.id}`, r.message_enc) : null;
            records.push({ object: r.object_name, key: r.source_key, status: r.status, message: msg == null ? null : raw ? msg : maskMessage(msg) });
          }
          return { finished: true, status: s.status, submission_id: s.id, transport: s.transport, objects: summary, records };
        });
      }
    }
  };

  // Record-level results, once per submission: failed records from Oracle's messages (tied to the top-level
  // record of the line), loaded = every other record of an object whose counts add up.
  async function collect(s) {
    // Collected once per submission, and again after a counts refresh (the earlier collection may have had nothing to match).
    const collectedSince = `select 1 from dw.audit_log where action = 'oracle.results_collected' and target = $1
      and at > coalesce((select max(at) from dw.audit_log where action = 'oracle.counts_refreshed' and target = $1), '-infinity'::timestamptz)`;
    const done = await tx(async t => (await t.query(collectedSince, [s.id])).rowCount > 0);
    if (done) return;
    const zipRow = await tx(t => currentZipFor(t, s.run_id, s.zip_sha256));
    const { dats } = readZip(zipRow.storage_path, zipRow.sha256);
    const client = makeClient(await connection()), tp = transportOf(client, s.transport);
    const st = await tp.status(s.request_id);
    const names = dats.map(d => d.object), rows = [];
    for (const d of dats) {
      const o = st.objects.find(x => matchName(x, names) === d.object);
      if (!o) continue; // Oracle reported nothing for this object: counts only, records are not guessed
      const failed = new Map(), general = [];
      // Oracle names a record by its source system ID, or only by the file line (lines written with user keys, or a line
      // it could not identify): both lead back to the record the line belongs to.
      const lineRoot = new Map(d.lines.map(l => [l.line, d.rootOf.get(l.ssid) ?? l.ssid]));
      if (o.id) for (const m of await tp.messages(s.request_id, o.id)) {
        if (m.type && !/ERROR/i.test(m.type)) continue;
        const key = (m.source_system_id ? d.rootOf.get(m.source_system_id) ?? m.source_system_id : null) ?? (m.line != null ? lineRoot.get(Number(m.line)) ?? null : null);
        if (key) failed.set(key, [failed.get(key), m.text].filter(Boolean).join(' | ')); else if (m.text) general.push(m.text);
      }
      if (o.loaded + o.failed === d.roots.length && failed.size === o.failed) {
        for (const k of d.roots) rows.push({ object: d.object, key: k, status: failed.has(k) ? 'failed' : 'loaded', message: failed.get(k) ?? null });
      } else if (failed.size) {
        for (const [k, msg] of failed) rows.push({ object: d.object, key: k, status: 'failed', message: msg }); // what Oracle named; the rest stay counts only
      } else if (o.unprocessed && !o.loaded && /ERROR/i.test(String(st.oracle_status ?? st.state ?? ''))) {
        // Imported fine, but Oracle loaded nothing because the load stopped on errors elsewhere in the same file set.
        // When Oracle stopped this file itself (its header, say), its own messages are the reason: every one of them, not a sample.
        const own = [...new Set(general)];
        const msg = own.length ? own.join(' | ').slice(0, 4000) : "These records weren't processed because of errors in another file of the same load; they go in once those are fixed.";
        for (const k of d.roots) rows.push({ object: d.object, key: k, status: 'failed', message: msg });
      } else if (general.length && o.failed) {
        for (const k of d.roots) rows.push({ object: d.object, key: k, status: 'failed', message: general.join(' | ') }); // Oracle named the file, not the lines
      }
    }
    await tx(async t => {
      await t.query('select 1 from dw.data_set_submission where id = $1 for update', [s.id]); // one collector at a time
      if ((await t.query(collectedSince, [s.id])).rowCount) return;
      for (const r of rows)
        await t.query('insert into dw.record_result (tenant_id, submission_id, object_name, source_key, status, message_enc) values ($1,$2,$3,$4,$5,$6) on conflict do nothing',
          [tenantId, s.id, r.object, r.key, r.status, r.message == null ? null : await t.enc(`record_result.message:${s.id}`, r.message)]);
      await audit(t, 'oracle-hcm-mcp', 'oracle.results_collected', s.id, { records: rows.length });
    });
  }
}

export async function callOracleTool(tools, name, args) {
  const t = tools[name];
  if (!t) throw new Error(`unknown tool ${name}`);
  return t.run(z.object(t.input).parse(args ?? {}));
}
