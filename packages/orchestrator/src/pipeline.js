// The stage engine. step(run) does the automatic work of the run's current stage and moves on until it reaches
// something only a person can do (choose fixes, edit mappings, approve a gate) or the load is still running.
// The gates themselves are enforced by store-mcp, files-mcp, oracle-hcm-mcp and database triggers, not here.
import { randomUUID, createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { STAGES, audit, catalogFor } from '@datawiz/core';
import { Catalog, planResolution, finishResolution } from '@datawiz/hdl';

const CATALOG = new Catalog(); // which object layouts are not yet proven on a pod (shown at the submit gate); template objects never are

const isAuto = new Set(['ingest', 'discover', 'verify']);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GATE_STAGE = { scope: 'scope', fixes: 'fix', mapping: 'map', submit: 'transform' };
export const REWIND_TO = ['scope', 'fix', 'map'];

export function createPipeline({ store, files, oracle, db, tenantId, actor = 'system', leaseMs = 120000, reviewCache = new Map(), targetEnvironment = 'test', sourceSystemOwner = 'HRC_SQLLOADER', live = null }) {
  // Live feed: while a run is being worked on (inside its lease), the main tool calls are reported as they start and finish,
  // with file paths and counts only.
  let curRun = null;
  const emit = (runId, ev) => { if (live) { try { live.emit(`${tenantId}:${runId}`, ev); } catch { /* never stops the work */ } } };
  const say = ev => { if (live && curRun) { try { live.emit(`${tenantId}:${curRun}`, ev); } catch { /* the feed never stops the work */ } } };
  const count = (list, sev) => (list || []).filter(i => i.severity === sev).length;
  const LIVE = {
    analyze_folder: { args: a => ({ folder: a.folder }), out: r => ({ files: r.files?.length ?? 0, skipped: r.skipped?.length ?? 0 }) },
    profile_file: { args: a => ({ path: a.path }), out: r => ({ rows: r.row_count ?? r.rows ?? null, columns: r.columns?.length ?? null }) },
    register_files: { args: a => ({ files: a.files?.length }), out: () => ({}) },
    save_scope: { args: a => ({ objects: (a.objects || []).map(o => o.object_name) }), out: () => ({}) },
    validate_files: { args: a => ({ objects: [...new Set((a.files || []).map(f => f.object))] }), out: r => ({ errors: count(r.issues, 'error'), warnings: count(r.issues, 'warning') }) },
    apply_fixes: { args: () => ({}), out: () => ({}) },
    propose_mappings: { args: a => ({ files: a.files?.length }), out: r => ({ mappings: (r || []).reduce((n, p) => n + (p.mappings?.length || 0), 0) }) },
    write_hdl: { args: () => ({}), out: r => ({ written: Object.values(r.results || {}).reduce((n, x) => n + (x.written || 0), 0), zip: !!r.zip }) },
    submit_hdl: { args: () => ({}), out: r => ({ request_id: r.request_id ?? null, transport: r.transport ?? null }) },
    get_status: { args: () => ({}), out: r => ({ status: r.status, percent: r.percent ?? null, finished: !!r.finished }) },
    get_results: { args: () => ({}), out: () => ({}) }
  };
  const traced = (side, call) => async (n, a) => {
    const t = LIVE[n];
    if (!live || !curRun || !t) return call(n, a);
    const t0 = Date.now();
    say({ kind: 'tool', side, tool: n, phase: 'start', ...t.args(a || {}) });
    try {
      const r = await call(n, a);
      say({ kind: 'tool', side, tool: n, phase: 'done', ms: Date.now() - t0, ...t.args(a || {}), ...t.out(r || {}) });
      return r;
    } catch (err) {
      say({ kind: 'tool', side, tool: n, phase: 'error', ms: Date.now() - t0, ...t.args(a || {}), error: String(err.message || err).slice(0, 300) });
      throw err;
    }
  };
  const S = traced('store', (n, a) => store.call(n, a)), F = traced('files', (n, a) => files.call(n, a)), O = traced('oracle', (n, a) => oracle.call(n, a));
  const tx = fn => db.withTenant(tenantId, fn);
  // One action per run at a time, across every API instance: a lease row in the database. The holder renews it while
  // it works; if the process dies the lease expires and the run can be picked up again.
  const exclusive = async (runId, fn) => {
    if (!UUID.test(String(runId))) throw Object.assign(new Error('run id must be a UUID'), { status: 400 });
    const me = `${hostname()}:${process.pid}:${randomUUID()}`, secs = Math.ceil(leaseMs / 1000);
    const got = await tx(async t => {
      if (!(await t.query('select 1 from dw.migration_run where id = $1', [runId])).rowCount) throw Object.assign(new Error('run not found'), { status: 404 });
      return (await t.query(`insert into dw.run_lease (run_id, tenant_id, holder, expires_at)
          select id, tenant_id, $2, clock_timestamp() + make_interval(secs => $3) from dw.migration_run where id = $1
        on conflict (run_id) do update set holder = excluded.holder, acquired_at = clock_timestamp(), expires_at = excluded.expires_at
          where dw.run_lease.expires_at < clock_timestamp()
        returning (xmax <> 0) as took_over`, [runId, me, secs])).rows[0];
    });
    if (!got) throw Object.assign(new Error('this run is already being worked on; try again when that finishes'), { status: 409 });
    if (got.took_over) await tx(t => audit(t, actor, 'lease.taken_over', runId, { reason: 'the previous holder stopped renewing' })).catch(() => {});
    let lost = false;
    const beat = setInterval(() => tx(t => t.query('update dw.run_lease set expires_at = clock_timestamp() + make_interval(secs => $3) where run_id = $1 and holder = $2', [runId, me, secs]))
      .then(r => { if (!r.rowCount) lost = true; }).catch(() => {}), Math.max(1000, leaseMs / 4));
    beat.unref?.();
    const outer = curRun;
    curRun = runId;
    try { return await fn(); } finally {
      curRun = outer;
      clearInterval(beat);
      await tx(t => t.query('delete from dw.run_lease where run_id = $1 and holder = $2', [runId, me])).catch(() => {});
      // Someone else may have worked on the run meanwhile; the gates and triggers still hold, but people should know.
      if (lost) await tx(t => audit(t, actor, 'lease.lost', runId, {})).catch(() => {});
    }
  };
  const gate = async (runId, g) => (await S('check_gate', { run_id: runId, gate: g })).approved;

  const detail = (runId, stage) => tx(async t => (await t.query('select detail from dw.run_stage_state where run_id = $1 and stage = $2', [runId, stage])).rows[0]?.detail ?? {});
  const setDetail = (runId, stage, patch) => tx(t => t.query("update dw.run_stage_state set detail = coalesce(detail, '{}'::jsonb) || $3::jsonb where run_id = $1 and stage = $2", [runId, stage, JSON.stringify(patch)]));
  // Fix choices can hold values people typed (names, ids): kept encrypted with the tenant key.
  const saveChoices = (runId, c) => tx(async t => t.query("update dw.run_stage_state set detail = coalesce(detail, '{}'::jsonb) || jsonb_build_object('choices_enc', $2::text) where run_id = $1 and stage = 'fix'",
    [runId, (await t.enc(`run.fix_choices:${runId}`, c)).toString('base64')]));
  const loadChoices = (runId, d) => (d.choices_enc ? tx(async t => JSON.parse(await t.dec(`run.fix_choices:${runId}`, Buffer.from(d.choices_enc, 'base64')))) : null);
  const scopeFiles = runId => tx(async t => (await t.query(`select o.object_name as object, f.path from dw.object_scope o join dw.source_file f on f.id = o.source_file_id
    where o.run_id = $1 and o.included order by o.load_wave, o.object_name`, [runId])).rows);
  const advance = (runId, stage, d) => S('advance_stage', { run_id: runId, stage, ...(d ? { detail: d } : {}) });
  async function recheck(runId) {
    const d = await detail(runId, 'fix'), files = d.fixed_files ?? d.files;
    if (!files?.length) return { issues: 0 };
    const ch = await Promise.resolve().then(() => loadChoices(runId, d)).catch(() => null);
    const v = await fullIssues(runId, files, ch?.reference_data && Object.keys(ch.reference_data).length ? ch.reference_data : undefined);
    return { issues: v.issues.filter(i => i.severity !== 'info').length };
  }
  // Validation with the instance's lists. A value missing from a list is then looked up on its own (the list may be longer
  // than what was read); values Oracle does have join the list and the files are checked once more.
  async function validateOnPod(args) {
    // Once columns have been matched (a run sent back from a later step), check with those matches, not a fresh guess.
    if (args.run_id) {
      const saved = await S('get_mappings', { run_id: args.run_id }).catch(() => []);
      delete args.run_id;
      if (saved?.length) args.mappings = saved.filter(m => m.source_path).map(m => ({ source_path: m.source_path, object_name: m.object_name, source_field: m.source_field, target_attribute: m.target_attribute, transform_spec: m.transform_spec }));
    }
    const iv = await instanceValues();
    const sets = iv?._sets, dates = iv?._dates; if (iv) { delete iv._sets; delete iv._dates; }
    const withPod = a => ({ ...a, ...(iv ? { instance_values: iv } : {}), ...(sets ? { instance_sets: sets } : {}), ...(dates ? { instance_dates: dates } : {}) });
    let v = await F('validate_files', withPod(args));
    const miss = v.issues.filter(i => i.rule_id === 'NOT_IN_ORACLE').flatMap(i => (i.missing_values || []).map(x => [i.instance_kind, x]));
    let found = 0;
    for (const [kind, value] of miss.slice(0, 40)) {
      const r = await O('lookup_reference', { kind, value, limit: 5 }).catch(() => null);
      if (r?.items?.length) { const list = reviewCache.get(`ref:${tenantId}:${kind}`)?.v; if (list && !list.includes(value)) list.push(value); iv[kind].push(value); found++; }
    }
    if (found) v = await F('validate_files', withPod(args));
    return v;
  }
  const fullIssues = async (runId, list, referenceData) => {
    const v = await validateOnPod({ run_id: runId, files: list, target_environment: targetEnvironment, ...(referenceData ? { reference_data: referenceData } : {}) });
    await S('save_issues', { run_id: runId, complete: true, issues: v.issues });
    return v;
  };

  // What a person reviews at each gate. Read-only, so anyone allowed to read the run can see it.
  const reviews = {
    scope: async run => ({ scope: await scopeFiles(run.id), suggestions: (await detail(run.id, 'discover')).suggestions,
      excluded: await tx(async t => (await t.query(`select o.object_name as object, f.path from dw.object_scope o left join dw.source_file f on f.id = o.source_file_id
        where o.run_id = $1 and not o.included order by o.load_wave, o.object_name`, [run.id])).rows) }),
    async fix(run) {
      const d = await detail(run.id, 'fix');
      const choices = await loadChoices(run.id, d);
      const current = d.fixed_files ?? d.files;
      // Findings with record numbers that refer to the files as they are now (the corrected copies after a fix round).
      const args = { files: current, target_environment: targetEnvironment, ...(choices?.reference_data && Object.keys(choices.reference_data).length ? { reference_data: choices.reference_data } : {}) };
      // Screens read this often; the findings change only when a fix round is saved. Every save re-encrypts the choices with a
      // fresh IV, so its ciphertext identifies the files' current content (corrected copies keep their path across rounds).
      // The masking setting is part of the key, so turning raw PII off is never answered from a cache built with it on.
      const raw = await tx(async t => (await t.query('select allow_raw_pii_to_llm from dw.tenant_settings')).rows[0]?.allow_raw_pii_to_llm === true);
      const key = `${run.id}|${raw}|${createHash('sha256').update(d.choices_enc ?? 'original').digest('hex')}|${JSON.stringify(args)}`;
      let hit = reviewCache.get(key), v = hit && Date.now() - hit.at < 10 * 60000 ? hit.v : null;
      if (!v) {
        v = await validateOnPod({ ...args, run_id: run.id });
        reviewCache.set(key, { v, at: Date.now() });
        if (reviewCache.size > 50) reviewCache.delete(reviewCache.keys().next().value);
      }
      const status = new Map((await S('list_issues', { run_id: run.id })).map(i => [i.code, i.status]));
      const open = v.issues.filter(i => i.severity !== 'info' && status.get(i.code) === 'open');
      await offerValues(open);
      return { files: current, open_errors: open.filter(i => i.severity === 'error').length, open_warnings: open.filter(i => i.severity === 'warning').length,
        issues: open, last_fix: d.last_fix ?? null, rounds: choices?.rounds?.length ?? 0 };
    },
    map: async run => ({ mappings: await S('get_mappings', { run_id: run.id }), ...(await detail(run.id, 'map')) }),
    async transform(run) {
      const d = await detail(run.id, 'transform');
      // The zip the database holds now, which is the one an approval will name.
      const cur = await tx(async t => (await t.query("select storage_path, sha256 from dw.hdl_file where run_id = $1 and object_name = '(zip)' and superseded_at is null order by created_at desc limit 1", [run.id])).rows[0]);
      // What the approver checks before anything is sent: the approved mappings and the exact lines in the zip.
      const mappings = await S('get_mappings', { run_id: run.id }).catch(() => []);
      const preview = cur ? await F('preview_hdl', { run_id: run.id, sha256: cur.sha256, max_lines: 30 }).catch(err => ({ error: err.message })) : null;
      const owner = await tx(async t => (await t.query("select detail->>'source_system_owner' as o from dw.audit_log where action = 'hdl.written' and target = $1 order by id desc limit 1", [run.id])).rows[0]?.o ?? null).catch(() => null);
      const unproven = Object.entries(d.results || {}).filter(([o, x]) => x.written && (CATALOG.objects[o]?.verified === false || !CATALOG.objects[o])).map(([o]) => o);
      return { ...d, zip: cur ? { path: cur.storage_path, sha256: cur.sha256 } : null, mappings, preview, source_system_owner: owner, unproven };
    }
  };
  // Values a person can pick for a missing or unknown value: Oracle's own (read-only lookups on the pod, cached for 10
  // minutes per tenant) or, for coded fields, the allowed codes. Attached to findings as options; nothing is chosen for them.
  const REF_KIND = [[/(^|\.)BusinessUnit(Name|ShortCode)$/, 'business_unit'], [/(^|\.)LegalEmployerName$|(^|\.)Employer$/, 'legal_employer'], [/(^|\.)(Job|)JobCode$|(^|\.)JobCode$/, 'job'],
    [/(^|\.)LocationCode$/, 'location'], [/(^|\.)DepartmentName$/, 'department'], [/(^|\.)(Entry)?GradeCode$/, 'grade'], [/SetCode$/, 'set']];
  const KEY_FIELD = { business_unit: 'Name', legal_employer: 'Name', job: 'JobCode', location: 'LocationCode', department: 'Name', grade: 'GradeCode', set: 'SetCode' };
  async function oracleValues(kind) {
    const ck = `ref:${tenantId}:${kind}`, hit = reviewCache.get(ck);
    if (hit && Date.now() - hit.at < 10 * 60000) return hit.v;
    let items = [], complete = true, unavailable = false;
    for (let offset = 0; offset < 1000; offset += 200) { // the whole list, page by page
      const r = await O('lookup_reference', { kind, limit: 200, offset }).catch(() => ({ items: [], unavailable: true }));
      if (r.unavailable) { unavailable = offset === 0; complete = false; break; }
      items.push(...(r.items || []));
      if (!r.has_more) break;
      if (offset + 200 >= 1000) complete = false;
    }
    const v = unavailable ? null : [...new Set(items.map(x => x[KEY_FIELD[kind]]).filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b)));
    if (v) {
      v.complete = complete;
      // Which set each value is in (locations, jobs, grades): a record must name that set or use a Common value.
      // When each value starts and ends, so a record is not pointed at one that does not exist yet on its date.
      v.dates = {}; for (const x of items) { const k = x[KEY_FIELD[kind]]; if (k && (x.EffectiveStartDate || x.EffectiveEndDate || x.ActiveStatus === 'I')) v.dates[k] = x.ActiveStatus === 'I' ? ['9999-12-31', null] : [x.EffectiveStartDate ? String(x.EffectiveStartDate).slice(0, 10) : null, x.EffectiveEndDate ? String(x.EffectiveEndDate).slice(0, 10) : null]; }
      if (['location', 'job', 'grade', 'department'].includes(kind)) { v.sets = {}; for (const x of items) if (x[KEY_FIELD[kind]] && x.SetCode) (v.sets[x[KEY_FIELD[kind]]] ||= []).includes(x.SetCode) || v.sets[x[KEY_FIELD[kind]]].push(x.SetCode); }
    }
    reviewCache.set(ck, { v, at: Date.now() });
    return v;
  }
  // The instance's lists, for checking a file's values before anything is sent. Only complete lists are used: a value
  // missing from a partial list may still exist. Nothing is read when no Oracle connection is set up.
  async function instanceValues() {
    if (process.env.DATAWIZ_CHECK_ON_POD === 'off') return null; // tests of what happens when Oracle itself refuses values
    const out = {};
    for (const kind of ['business_unit', 'legal_employer', 'job', 'location', 'department', 'grade', 'set']) {
      const v = await oracleValues(kind).catch(() => null);
      if (v?.length && v.complete) { out[kind] = [...v]; if (v.sets && Object.keys(v.sets).length) (out._sets ||= {})[kind] = v.sets; if (v.dates && Object.keys(v.dates).length) (out._dates ||= {})[kind] = v.dates; }
    }
    return Object.keys(out).length ? out : null;
  }
  const PREFIX = { Department: 'DEPT', Position: 'POS', Job: 'JOB', JobFamily: 'JF', Location: 'LOC', Grade: 'GRD', Worker: 'EMP', Contact: 'CON', ExternalBankAccount: 'BANK' };
  async function offerValues(issues) {
    for (const i of issues) {
      // A key that names the record itself (a new code or source system ID, not a reference to something in Oracle):
      // offer to make up unique values from each record's own details.
      const at = i.attribute && CATALOG.objects[i.object_name]?.attributes.find(a => a.path === i.attribute);
      const obj = CATALOG.objects[i.object_name];
      const isNewKey = at && !at.ref && (at.type === 'key' || obj?.key?.includes(at.path) || obj?.unique?.some(u => u.length === 1 && u[0] === at.path)) || /\.SourceSystemId$/.test(i.attribute || '');
      if (['REQUIRED_MISSING', 'REQUIRED_BLANK', 'DUPLICATE_KEY'].includes(i.rule_id) && isNewKey)
        i.generate = { prefix: PREFIX[i.object_name] || String(i.object_name).replace(/[^A-Z]/g, '').slice(0, 4) || 'REC', max: at?.max ?? 30 };
      if (i.generate && !/make up new unique values/.test(i.recommendation || '')) {
        i.recommendation = `${i.recommendation} Or let DataWiz make up new unique values (like ${i.generate.prefix}_SMITH_001: a prefix, words from the record and its number), which you can change before saving.`;
      }
      if (!['REQUIRED_MISSING', 'REQUIRED_BLANK', 'REFERENCE_MISSING', 'LOOKUP_VALUE', 'NOT_IN_ORACLE', 'WRONG_SET', 'NOT_ACTIVE_ON_DATE'].includes(i.rule_id) || !i.attribute) continue;
      const kind = REF_KIND.find(([rx]) => rx.test(i.attribute))?.[1];
      if (kind) {
        const v = await oracleValues(kind);
        // Only values the records can use: in the Common set or in the set they name.
        if (['WRONG_SET', 'NOT_ACTIVE_ON_DATE'].includes(i.rule_id) && i.usable?.length) Object.assign(i, { options: i.usable, options_from: 'oracle', options_kind: kind });
        else if (v?.length) Object.assign(i, { options: v.slice(0, 200), options_from: 'oracle', options_kind: kind });
        else if (v && !v.length && i.rule_id.startsWith('REQUIRED')) i.recommendation = `${i.recommendation} (Your Oracle instance has no ${kind.replace('_', ' ')}s DataWiz can read, so type the value Oracle uses.)`;
        if (i.options?.length === 1 && i.rule_id.startsWith('REQUIRED')) i.suggested = { value: i.options[0], why: `the only ${kind.replace('_', ' ')} in your Oracle instance` };
        continue;
      }
      const attr = CATALOG.objects[i.object_name]?.attributes.find(a => a.path === i.attribute);
      const codes = attr?.type === 'lookup' ? CATALOG.lookups[attr.lookup]?.codes : null;
      if (codes?.length) Object.assign(i, { options: codes, options_from: 'codes' });
      if (i.options_from === 'load' && i.options?.length === 1 && i.rule_id.startsWith('REQUIRED')) i.suggested = { value: i.options[0], why: `the only ${String(i.options_kind || 'record').toLowerCase()} in this load` };
    }
  }
  const GATE_OF = { scope: 'scope', fix: 'fixes', map: 'mapping', transform: 'submit' };

  const handlers = {
    async ingest(run) {
      const a = await F('analyze_folder', { folder: run.source_folder });
      const registered = [];
      for (const f of a.files) {
        const p = await F('profile_file', { path: f.path });
        registered.push({ path: f.path, format: f.format, sha256: f.sha256, size_bytes: f.size_bytes, row_count: f.row_count,
          columns: p.columns.map(c => ({ name: c.name, inferred_type: c.inferred_type, null_pct: c.null_pct, distinct_count: c.distinct_count, is_key: !!c.is_key, ...(c.pii_class ? { pii_class: c.pii_class } : {}) })) });
      }
      if (!registered.length) {
        const why = (a.skipped || []).slice(0, 3).map(x => `${String(x.path).split('/').pop()}: ${x.reason}`).join('; ');
        return { stop: `no file could be read${why ? ` (${why})` : ''}`, skipped: a.skipped };
      }
      await S('register_files', { run_id: run.id, files: registered });
      const suggestions = a.files.map(f => ({ path: f.path, rows: f.row_count, best: f.objects[0] ?? null, alternatives: f.objects.slice(1) }));
      await advance(run.id, 'discover', { suggestions, relationships: a.relationships, skipped: a.skipped });
    },
    async discover(run) {
      const { suggestions = [] } = await detail(run.id, 'discover');
      // A correction run carries records of one object: it keeps that object instead of guessing again from the edited columns.
      const origin = await tx(async t => (await t.query("select detail from dw.audit_log where action = 'run.correction_started' and detail->>'correction_run' = $1 limit 1", [run.id])).rows[0]?.detail);
      const fixed = origin?.objects?.length === 1 ? origin.objects[0] : origin?.changes?.length && new Set(origin.changes.map(c => c.object)).size === 1 ? origin.changes[0].object : null;
      const objects = suggestions.filter(s => s.best || fixed).map(s => fixed
        ? { object_name: fixed, record_count: s.rows, confidence: 100, load_wave: CATALOG.objects[fixed]?.wave ?? s.best?.load_wave ?? 5, source_path: s.path }
        : { object_name: s.best.object_name, record_count: s.rows, confidence: s.best.confidence, load_wave: s.best.load_wave, source_path: s.path });
      await S('save_scope', { run_id: run.id, objects });
      await advance(run.id, 'scope');
    },
    async scope(run) {
      const r = await advance(run.id, 'verify');
      if (!r.moved) return { waiting_for: 'scope', review: await reviews.scope(run) };
    },
    async verify(run) {
      const list = await scopeFiles(run.id);
      if (!list.length) return { stop: 'nothing is in scope' };
      const v = await fullIssues(run.id, list);
      await advance(run.id, 'fix', { files: list, summary: v.summary });
    },
    async fix(run) {
      const r = await advance(run.id, 'map');
      if (r.moved) return;
      return { waiting_for: 'fixes', review: await reviews.fix(run) };
    },
    async map(run) {
      const d = await detail(run.id, 'map');
      if (!d.proposed) {
        const fx = await detail(run.id, 'fix');
        const list = fx.fixed_files ?? fx.files;
        const memory = {};
        for (const f of list) {
          const p = await F('profile_file', { path: f.path });
          const hits = [];
          for (const c of p.columns) for (const m of await S('search_similar_mappings', { object_name: f.object, source_field: c.name, k: 1 })) hits.push(m);
          if (hits.length) memory[f.path] = hits;
        }
        const proposals = await F('propose_mappings', { files: list, memory });
        for (const p of proposals) await S('save_mappings', { run_id: run.id, object_name: p.object_name, source_path: p.source_path, replace: true, mappings: p.mappings });
        await setDetail(run.id, 'map', { proposed: true, missing_required: Object.fromEntries(proposals.map(p => [p.source_path, p.missing_required])),
          unmapped_columns: Object.fromEntries(proposals.map(p => [p.source_path, p.unmapped_columns])) });
      }
      const r = await advance(run.id, 'transform');
      if (!r.moved) return { waiting_for: 'mapping', review: await reviews.map(run) };
    },
    async transform(run) {
      let d = await detail(run.id, 'transform');
      if (!d.zip) {
        // The tenant's setting wins (must exist in the pod's HRC_SOURCE_SYSTEM_OWNER lookup); the option is the fallback.
        const owner = (await db.getSettings(tenantId))?.source_system_owner || sourceSystemOwner;
        const w = await F('write_hdl', { run_id: run.id, source_system_owner: owner });
        if (!w.zip) {
          // Say which records and why, grouped, so the person knows what to change (the record editor is one click back).
          const why = new Map();
          for (const [o, r] of Object.entries(w.results || {})) for (const x of r.rejected || []) {
            const k = `${o}: ${String(x.reason).replace(/"[^"]*"/, 'value')}`, e = why.get(k) || { text: `${o}: ${x.reason}`, recs: [] }; e.recs.push(x.record); why.set(k, e);
          }
          const list = [...why.values()].slice(0, 3).map(e => `${e.text} (record${e.recs.length > 1 ? 's' : ''} ${e.recs.slice(0, 5).join(', ')})`).join('; ');
          return { stop: list ? `no record could be written: ${list}. Go back to "Fix problems" to edit those records` : w.message, results: w.results };
        }
        await S('remember_approved_mappings', { run_id: run.id });
        d = { zip: w.zip, results: Object.fromEntries(Object.entries(w.results).map(([o, x]) => [o, { records: x.records, written: x.written, rejected: x.rejected_count }])), notes: w.notes.slice(0, 20) };
        await setDetail(run.id, 'transform', d);
      }
      const r = await advance(run.id, 'upload');
      if (!r.moved) return { waiting_for: 'submit', review: await reviews.transform(run) };
    },
    async upload(run) {
      const d = await detail(run.id, 'upload');
      if (!d.submission) {
        const s = await O('submit_hdl', { run_id: run.id });
        await setDetail(run.id, 'upload', { submission: { id: s.submission_id, transport: s.transport, request_id: s.request_id } });
      }
      const p = await O('get_status', { run_id: run.id });
      if (!p.finished) return { loading: p };
      await advance(run.id, 'results', { status: p.status, percent: p.percent });
      if (['failed', 'stopped'].includes(p.status)) await tx(t => t.query("update dw.migration_run set status = 'failed', updated_at = now() where id = $1", [run.id]));
    },
    async results(run) {
      const r = await O('get_results', { run_id: run.id, limit: 1 });
      await tx(t => t.query("update dw.migration_run set status = 'completed', updated_at = now() where id = $1 and status <> 'failed'", [run.id]));
      await advance(run.id, 'closed', { objects: r.objects });
      return { done: true, results: r.objects };
    },
    async closed(run) { return { done: true, results: (await detail(run.id, 'closed')).objects ?? null }; }
  };

  async function runSteps(runId) {
    {
      for (let guard = 0; guard < STAGES.length + 2; guard++) {
        const run = (await S('get_run_state', { run_id: runId })).run;
        if (run.status === 'cancelled') return { stopped: true, stage: run.current_stage }; // a stopped migration does nothing more
        say({ kind: 'stage', stage: run.current_stage });
        const out = await handlers[run.current_stage](run);
        if (out?.waiting_for) say({ kind: 'wait', gate: out.waiting_for });
        if (out?.stop) say({ kind: 'stop', reason: String(out.stop).slice(0, 300) });
        // The screen says why a step stopped, not only the live feed (kept per run until the run moves on).
        if (out?.stop) reviewCache.set(`stop:${runId}`, { stage: run.current_stage, reason: String(out.stop).slice(0, 300) }); else if (out) reviewCache.delete(`stop:${runId}`);
        if (out?.done) say({ kind: 'done' });
        if (out) return { run_id: runId, stage: (await S('get_run_state', { run_id: runId })).run.current_stage, ...out };
      }
      throw new Error('the run did not settle');
    }
  }
  const step = runId => exclusive(runId, () => runSteps(runId));

  /** Where the run is and what it waits for, without doing any work (for screens and read-only people). */
  async function view(runId) {
    const state = await S('get_run_state', { run_id: runId });
    const run = state.run, g = GATE_OF[run.current_stage];
    const out = { state, stage: run.current_stage, waiting_for: null, review: null };
    if (run.status === 'cancelled') return { ...out, cancelled: true }; // stopped: nothing waits, nothing moves on
    const stopped = reviewCache.get(`stop:${runId}`);
    if (stopped?.stage === run.current_stage) out.stopped = stopped.reason;
    if (g && !state.gates.find(x => x.gate === g)?.approved) {
      const ready = run.current_stage === 'map' ? (await detail(runId, 'map')).proposed : run.current_stage === 'transform' ? (await detail(runId, 'transform')).zip : true;
      if (ready) Object.assign(out, { waiting_for: g, review: await reviews[run.current_stage](run) });
    } else if (run.current_stage === 'upload' && (await detail(runId, 'upload')).submission) out.loading = await O('get_status', { run_id: runId });
    else if (['results', 'closed'].includes(run.current_stage)) out.results = (await O('get_results', { run_id: runId, limit: 1 })).objects;
    return out;
  }
  const activity = runId => tx(async t => (await t.query(`select l.at, l.action, l.target, coalesce(u.display_name, l.actor) as who
      from dw.audit_log l left join dw.app_user u on l.actor = 'user:' || u.id::text
      where l.target = $1 or l.target like $1 || '/%' or (l.action like 'oracle.%' and l.target in (select id::text from dw.data_set_submission where run_id = $2))
      order by l.id desc limit 200`, [runId, runId])).rows);

  /** True when a path belongs to this run: one of its legacy files or a corrected copy from a fix round. */
  async function runPath(runId, path) {
    const src = await tx(async t => (await t.query('select 1 from dw.source_file where run_id = $1 and path = $2 limit 1', [runId, path])).rowCount);
    if (src) return true;
    return ((await detail(runId, 'fix')).fixed_files ?? []).some(f => f.path === path);
  }

  const forget = runId => { for (const k of [...reviewCache.keys()]) if (k.startsWith(`${runId}|`)) reviewCache.delete(k); };

  return {
    step, view, activity, runPath,
    /** Run fn holding the run's lease (used for approvals, so a gate is not decided while a fix round or rewind is running). */
    withLease: (runId, fn) => exclusive(runId, fn),
    /** Create a run without working on it, so a screen can follow the first steps live. */
    async create({ name, source_folder }) { return { run_id: (await S('create_run', { name, source_folder })).id }; },
    /**
     * Load errors (D-051): the records Oracle refused, grouped by what is wrong, with the value Oracle holds where it can be
     * looked up (read-only) on the pod. Nothing changes until a person chooses fixes and starts a correction run.
     */
    async resolution(runId) {
      const failures = [];
      for (let offset = 0; offset < 5000; offset += 500) {
        const r = await O('get_results', { run_id: runId, status: 'failed', limit: 500, offset });
        for (const x of r.records || []) for (const m of String(x.message ?? '').split(' | ')) failures.push({ object: x.object, key: x.key, message: m });
        if ((r.records || []).length < 500) break;
      }
      if (!failures.length) {
        // Oracle gave counts but tied no message to a record: read its messages for the load and explain them anyway.
        const lm = await O('load_messages', { run_id: runId }).catch(() => ({ messages: [] }));
        const fl = (lm.messages || []).map(m => ({ object: m.object, key: m.line != null ? `line ${m.line}` : 'whole file', message: m.text }));
        if (!fl.length) return { proposals: [], guidance: [], unmatched: [], failed: 0, counts_only: true };
        // Files that imported fine but loaded nothing were held back by the errors in the others.
        const objs = (await O('get_results', { run_id: runId, limit: 1 }).catch(() => ({ objects: [] }))).objects || [];
        for (const o of objs) if (o.total && !o.loaded && !fl.some(f => f.object === o.object))
          fl.push({ object: o.object, key: `${o.total} records`, message: "These records weren't processed because of errors in another file of the same load; they go in once those are fixed." });
        const plan = planResolution(await tx(t => catalogFor(t)), fl, {});
        emit(runId, { kind: 'tool', text: `Read ${fl.length} Oracle message${fl.length === 1 ? '' : 's'} for this load` });
        return { ...plan, failed: fl.length, from_messages: true };
      }
      // A file stopped by its header: read every message Oracle gave for it, since a record's note may hold only some of them.
      if (failures.some(f => /METADATA line|file definition/i.test(f.message))) {
        const lm = await O('load_messages', { run_id: runId }).catch(() => ({ messages: [] }));
        for (const m of lm.messages || []) {
          const k = failures.find(f => f.object === m.object)?.key;
          if (k && !failures.some(f => f.object === m.object && f.message === m.text)) failures.push({ object: m.object, key: k, message: m.text });
        }
      }
      // A file Oracle stopped itself is not "held back by another file".
      const stopped = new Set(failures.filter(f => /METADATA line|file definition/i.test(f.message)).map(f => f.object));
      for (let i = failures.length - 1; i >= 0; i--) if (stopped.has(failures[i].object) && /because of errors in another file/i.test(failures[i].message)) failures.splice(i, 1);
      const keys = {}; for (const f of failures) (keys[f.object] ||= new Set()).add(f.key);
      const ctx = await F('correction_context', { run_id: runId, keys: Object.fromEntries(Object.entries(keys).map(([o, k]) => [o, [...k]])) });
      const plan = planResolution(await tx(t => catalogFor(t)), failures, ctx.records);
      await finishResolution(plan, (kind, value, opts = {}) => O('lookup_reference', { kind, ...(value != null ? { value: String(value), limit: 5 } : { limit: 200, ...(opts.set ? { set: opts.set } : {}) }) }));
      emit(runId, { kind: 'tool', text: `Looked at ${failures.length} Oracle message${failures.length === 1 ? '' : 's'}: ${plan.proposals.length} fix${plan.proposals.length === 1 ? '' : 'es'} proposed, ${plan.unmatched.length} left for a person` });
      return { ...plan, failed: new Set(failures.map(f => `${f.object}\u0001${f.key}`)).size };
    },
    /** Write corrected copies of the refused records with the values a person chose, and open a correction run on them. */
    async correct(runId, changes, who, { drop_fields = [], resend = [] } = {}) {
      const run = (await S('get_run_state', { run_id: runId })).run;
      // Columns Oracle's file for an object doesn't have: remembered for this project, so this and later files leave them out.
      for (const d of drop_fields) if (d.fields?.length) {
        await S('learn_layout', { object: d.object, fields: d.fields, run_id: runId });
        emit(runId, { kind: 'human', text: `${who} chose to leave ${d.fields.join(', ')} out of the ${d.object} file` });
      }
      // A file Oracle refused as a whole goes again with every record, and so do the files it held back.
      if (drop_fields.length && !resend.length) resend = ((await O('get_results', { run_id: runId, limit: 1 }).catch(() => ({ objects: [] }))).objects || []).filter(o => o.total && (o.loaded || 0) < o.total).map(o => o.object);
      const w = await F('write_correction', { run_id: runId, changes, ...(resend.length ? { resend } : {}) });
      // "Corrections: <first run>", then "(2)", "(3)"... instead of stacking the prefix.
      const stacked = (run.name.match(/^(Corrections: )+/)?.[0].length ?? 0) / 'Corrections: '.length, numbered = /\((\d+)\)$/.exec(run.name);
      const base = run.name.replace(/^(Corrections: )+/, '').replace(/ \(\d+\)$/, ''), n = stacked ? Math.max(Number(numbered?.[1] || 0), stacked) + 1 : 1;
      const created = (await S('create_run', { name: `Corrections: ${base}${n > 1 ? ` (${n})` : ''}`.slice(0, 120), source_folder: w.folder })).id;
      await tx(t => audit(t, actor, 'run.correction_started', runId, { correction_run: created, folder: w.folder, objects: [...new Set([...changes.map(c => c.object), ...resend])],
        changes: changes.map(c => ({ object: c.object, attribute: c.attribute, value: c.value, records: c.keys.length })), dropped: drop_fields, resent: resend }));
      emit(runId, { kind: 'human', text: `${who} started a correction run with ${w.files.reduce((n, f) => n + f.records, 0)} corrected records` });
      return { run_id: created, folder: w.folder, files: w.files };
    },
    /** Note a person's action in the live feed. */
    note: (runId, text) => { if (live) live.emit(`${tenantId}:${runId}`, { kind: 'human', text: String(text).slice(0, 200) }); },
    async start({ name, source_folder }) {
      const run = await S('create_run', { name, source_folder });
      return step(run.id);
    },
    /**
     * One round of a person's fix choices, applied to the files as they are now (the originals, or the corrected copies of the
     * previous round), so record numbers match the review. Everything is then re-validated, as the fixes gate requires.
     * choices: { codes, cell_edits, constants, exclude_records, ignore (warning codes), reference_data (keys that exist in Oracle) }
     */
    chooseFixes: (runId, c) => exclusive(runId, async () => {
      forget(runId); // the files change in this round, even if a later step fails
      if (await gate(runId, 'fixes')) throw Object.assign(new Error('the fixes are approved; a person must reject that approval before fixes change'), { status: 409 });
      const run = (await S('get_run_state', { run_id: runId })).run;
      if (run.current_stage !== 'fix') throw Object.assign(new Error(`fixes are chosen in the fix stage; this run is in ${run.current_stage}`), { status: 409 });
      const d = await detail(runId, 'fix');
      const prev = (await loadChoices(runId, d)) ?? { rounds: [], reference_data: {} };
      // The screen sends the round it was looking at; record numbers from an older round would point at the wrong records.
      if (c.expected_round != null && Number(c.expected_round) !== prev.rounds.length) throw Object.assign(new Error('the findings changed since you looked; reload and choose again'), { status: 409 });
      const reference_data = { ...prev.reference_data };
      for (const [k, vals] of Object.entries(c.reference_data ?? {})) reference_data[k] = [...new Set([...(reference_data[k] ?? []), ...vals])];
      const refData = Object.keys(reference_data).length ? reference_data : undefined;
      const current = d.fixed_files ?? d.files;
      const changes = (c.codes ?? []).length + (c.cell_edits ?? []).length + (c.constants ?? []).length + (c.exclude_records ?? []).length;
      let next = current, outputs = d.last_fix?.outputs ?? [];
      if (changes) {
        const fx = await F('apply_fixes', { files: current, run_id: runId, codes: c.codes ?? [], cell_edits: c.cell_edits ?? [], constants: c.constants ?? [],
          exclude_records: c.exclude_records ?? [], ...(refData ? { reference_data: refData } : {}) });
        next = fx.files_for_next_step;
        outputs = fx.outputs.map(o => ({ source: o.source, output: o.output, rows_in: o.rows_in, rows_out: o.rows_out }));
      }
      // The audit trail: who chose what (counts only; typed values stay in the encrypted choices).
      for (const code of c.codes ?? []) await S('resolve_issue', { run_id: runId, code, kind: 'auto' });
      for (const code of c.ignore ?? []) await S('resolve_issue', { run_id: runId, code, kind: 'ignore' });
      await S('append_audit', { action: 'fixes.chosen', target: runId, detail: { codes: c.codes ?? [], ignored: c.ignore ?? [], cell_edits: (c.cell_edits ?? []).length,
        excluded: (c.exclude_records ?? []).reduce((n, x) => n + x.records.length, 0), constants: (c.constants ?? []).map(k => k.attribute), reference_keys: Object.keys(c.reference_data ?? {}) } });
      const v = await fullIssues(runId, next, refData);
      await saveChoices(runId, { rounds: [...prev.rounds, c], reference_data });
      await setDetail(runId, 'fix', { fixed_files: next, last_fix: { outputs, remaining: v.summary } });
      return runSteps(runId);
    }),
    /** A person's edit to the proposed mappings of one file, before the mapping gate is approved. */
    saveMappings: (runId, m) => exclusive(runId, async () => {
      if (await gate(runId, 'mapping')) throw Object.assign(new Error('the mapping is approved and frozen'), { status: 409 });
      // Named in the audit first, so the four-eyes rule knows who edited the mapping even if the save is interrupted.
      await S('append_audit', { action: 'mapping.edited', target: runId, detail: { object_name: m.object_name, source_path: m.source_path, rows: m.mappings?.length ?? 0 } });
      await S('save_mappings', { run_id: runId, object_name: m.object_name, source_path: m.source_path, replace: true, mappings: m.mappings });
      return S('get_mappings', { run_id: runId, object_name: m.object_name });
    }),
    /** Include or leave out business objects found in the folder, before the scope is approved. */
    setScope: (runId, objects) => exclusive(runId, async () => {
      if (!Array.isArray(objects) || !objects.length || objects.some(o => typeof o?.object_name !== 'string' || typeof o?.included !== 'boolean'))
        throw Object.assign(new Error('objects must be a list of { object_name, included }'), { status: 400 });
      const run = (await S('get_run_state', { run_id: runId })).run;
      if (run.current_stage !== 'scope') throw Object.assign(new Error(`the scope is changed in the scope stage; this run is in ${run.current_stage}`), { status: 409 });
      await tx(async t => {
        for (const o of objects) {
          const r = await t.query('update dw.object_scope set included = $3 where run_id = $1 and object_name = $2', [runId, o.object_name, o.included]);
          if (!r.rowCount) throw Object.assign(new Error(`not found: ${o.object_name} is not in this run's scope`), { status: 404 });
        }
        if (!(await t.query('select 1 from dw.object_scope where run_id = $1 and included', [runId])).rowCount) throw Object.assign(new Error('at least one business object must stay in scope'), { status: 409 });
        await audit(t, actor, 'scope.edited', runId, { objects: objects.map(o => ({ object_name: o.object_name.slice(0, 80), included: o.included })) });
      });
      return reviews.scope(run);
    }),
    /**
     * An approver sends a run back to an earlier stage (scope, fixes or mapping), for example to change the scope after it
     * was approved. Every approval from that stage on is revoked, later stages start again, and the audit names who and why.
     * Refused once anything was submitted to Oracle.
     */
    rewind: (runId, to, reason) => exclusive(runId, async () => {
      if (!REWIND_TO.includes(to)) throw Object.assign(new Error(`a run can go back to ${REWIND_TO.join(', ')}`), { status: 400 });
      if (!reason || String(reason).trim().length < 3) throw Object.assign(new Error('say why the run goes back'), { status: 400 });
      const out = await tx(async t => {
        const run = (await t.query('select id, current_stage from dw.migration_run where id = $1 for update', [runId])).rows[0];
        const at = STAGES.indexOf(run.current_stage), target = STAGES.indexOf(to);
        if (target >= at) throw Object.assign(new Error(`the run is in ${run.current_stage}; it can only go back`), { status: 409 });
        // Any submission, even a failed one, may have loaded some records into Oracle; resubmitting could duplicate them.
        if ((await t.query('select 1 from dw.data_set_submission where run_id = $1', [runId])).rowCount)
          throw Object.assign(new Error('this run was submitted to Oracle; start a new run instead'), { status: 409 });
        const revoked = [];
        for (const [g, st] of Object.entries(GATE_STAGE)) {
          if (STAGES.indexOf(st) < target) continue;
          const last = (await t.query('select decision from dw.approval where run_id = $1 and gate = $2 order by created_at desc, id desc limit 1', [runId, g])).rows[0];
          if (last?.decision !== 'approved') continue;
          await t.query("insert into dw.approval (tenant_id, run_id, gate, decision, decided_by, comment) select tenant_id, id, $2, 'revoked', $3, $4 from dw.migration_run where id = $1",
            [runId, g, actor, String(reason).slice(0, 500)]);
          revoked.push(g);
        }
        // Later stages start again; the target stage keeps its work (fix choices, edited mappings) so people carry on from it.
        await t.query("update dw.run_stage_state set status = 'pending', detail = '{}'::jsonb, started_at = null, finished_at = null where run_id = $1 and stage = any($2::text[])", [runId, STAGES.slice(target + 1)]);
        await t.query("update dw.run_stage_state set status = 'running', finished_at = null where run_id = $1 and stage = $2", [runId, to]);
        await t.query("update dw.hdl_file set superseded_at = now() where run_id = $1 and superseded_at is null", [runId]);
        await t.query("update dw.migration_run set current_stage = $2, status = 'active', updated_at = now() where id = $1", [runId, to]);
        forget(runId);
        await audit(t, actor, 'run.rewound', runId, { from: run.current_stage, to, revoked, reason: String(reason).slice(0, 500) });
        return { from: run.current_stage, to, revoked };
      });
      // Back at the fixes: check the files again as they are now, against the instance as it is now, so findings that
      // appeared since (new checks, values added or removed in Oracle) are listed and must be dealt with.
      if (to === 'fix') await recheck(runId).catch(err => console.error(`re-check after going back failed: ${err.message}`));
      return out;
    }),
    /** At the fixes: check the files again (and the instance's current values). Read-only on Oracle; nothing is approved. */
    recheck: runId => exclusive(runId, async () => {
      const run = await tx(async t => (await t.query('select current_stage from dw.migration_run where id = $1', [runId])).rows[0]);
      if (run?.current_stage !== 'fix') throw Object.assign(new Error('a run is checked again at the fixes step'), { status: 409 });
      for (const k of [...reviewCache.keys()]) if (String(k).startsWith(`ref:${tenantId}:`) || String(k).startsWith(`${runId}|`)) reviewCache.delete(k);
      const r = await recheck(runId); forget(runId); return r;
    }),
    auto: isAuto
  };
}
