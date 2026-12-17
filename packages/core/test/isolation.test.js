// Tenant isolation, encryption, gates and audit tests against the local Postgres (app role, NOBYPASSRLS).
import { describe, it as test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { TenantStore, createPool, encrypt, decrypt, newDek, recordApproval, LocalKek, keyVersionOf, mappingDigest, loadMappings } from '@datawiz/core';
import { runHooks } from '../../files-mcp/src/runstore.js';
import { callTool } from '../../store-mcp/src/tools.js';

const store = new TenantStore();
const sfx = randomBytes(3).toString('hex');
let A, B, runA;
const ctxA = () => ({ tenantId: A, actor: 'tester-a' });
const ctxB = () => ({ tenantId: B, actor: 'tester-b' });
const TABLES = ['tenant_dek', 'tenant_settings', 'app_user', 'oracle_connection', 'migration_run', 'run_stage_state', 'source_file', 'source_column', 'entity_relationship',
  'object_scope', 'validation_issue', 'fix_action', 'approval', 'field_mapping', 'mapping_memory', 'conversation_memory', 'hdl_file',
  'data_set_submission', 'bo_status', 'record_result', 'audit_log'];

describe('tenant isolation', () => {
before(async () => {
  A = await store.provisionTenant(`t-a-${sfx}`, 'Test tenant A');
  B = await store.provisionTenant(`t-b-${sfx}`, 'Test tenant B');
  runA = (await callTool(store, ctxA(), 'create_run', { name: 'Run A', source_folder: 'legacy/2026-12' })).id;
  await callTool(store, ctxA(), 'register_files', { run_id: runA, files: [{ path: 'employees.csv', format: 'csv', sha256: 'x', size_bytes: 10, row_count: 2,
    columns: [{ name: 'NATIONAL_ID', inferred_type: 'text', pii_class: 'national_id', samples: ['123-45-6789'] }] }] });
  await callTool(store, ctxA(), 'save_issues', { run_id: runA, issues: [
    { code: 'V-101', fingerprint: 'Worker|employees|LOOKUP_VALUE|SEX', rule_id: 'LOOKUP_VALUE', object_name: 'Worker', severity: 'error', file_path: 'employees.csv', column_name: 'SEX', affected_rows: 3, title: 't', detail: 'd', recommendation: 'r', auto_fixable: true },
    { code: 'V-105', fingerprint: 'Worker|employees|DATE_AMBIGUOUS|BIRTHDATE', rule_id: 'DATE_AMBIGUOUS', object_name: 'Worker', severity: 'warning', affected_rows: 2, title: 't', detail: 'd', recommendation: 'r', auto_fixable: true }] });
  await callTool(store, ctxA(), 'save_memory', { run_id: runA, kind: 'decision', summary: 'Legal employer is Brightline US LLC', content: 'full text with E1001' });
});
after(() => store.close());

test('crypto: values are bound to tenant and context', () => {
  const dek = newDek();
  const c = encrypt(dek, A, 'col', 'secret');
  assert.equal(decrypt(dek, A, 'col', c), 'secret');
  assert.throws(() => decrypt(dek, B, 'col', c));
  assert.throws(() => decrypt(dek, A, 'other', c));
  assert.throws(() => decrypt(newDek(), A, 'col', c));
});

test('RLS: tenant B sees none of tenant A rows in any table', async () => {
  await store.withTenant(B, async tx => {
    for (const t of TABLES) {
      const r = await tx.query(`select count(*)::int n from dw.${t} where tenant_id = $1`, [A]);
      assert.equal(r.rows[0].n, 0, `dw.${t} leaked`);
    }
    assert.equal((await tx.query('select count(*)::int n from dw.tenant')).rows[0].n, 1);
  });
  await store.withTenant(A, async tx => assert.ok((await tx.query('select count(*)::int n from dw.validation_issue')).rows[0].n >= 2));
});

test('RLS: no tenant in context means no rows', async () => {
  const pool = createPool({ max: 1 });
  for (const t of ['tenant', 'migration_run', 'audit_log', 'tenant_dek', 'tenant_settings'])
    assert.equal((await pool.query(`select count(*)::int n from dw.${t}`)).rows[0].n, 0, t);
  await pool.end();
});

test('RLS: every table with a tenant_id has forced row-level security and a tenant policy', async () => {
  const pool = createPool({ max: 1 });
  const rows = (await pool.query(`select c.relname, c.relrowsecurity, c.relforcerowsecurity,
      exists (select 1 from pg_policies p where p.schemaname = 'dw' and p.tablename = c.relname) as has_policy
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'dw' and c.relkind = 'r' and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)`)).rows;
  await pool.end();
  assert.ok(rows.length >= 24, `found ${rows.length} tenant tables`);
  for (const r of rows) assert.ok(r.relrowsecurity && r.relforcerowsecurity && r.has_policy, `${r.relname} lacks forced RLS or a policy`);
});

test('RLS: cannot write rows for another tenant', async () => {
  await assert.rejects(store.withTenant(B, tx => tx.query("insert into dw.migration_run (tenant_id, name, source_folder, created_by) values ($1,'x','y','z')", [A])), /row-level security/);
});

test('privileges: audit and approvals are append-only; keys change only through functions', async () => {
  await assert.rejects(store.withTenant(A, tx => tx.query("update dw.audit_log set actor = 'x'")), /permission denied|append-only/);
  await assert.rejects(store.withTenant(A, tx => tx.query('delete from dw.approval')), /permission denied/);
  await assert.rejects(store.withTenant(A, tx => tx.query('update dw.tenant_dek set wrapped_dek = null')), /permission denied/);
  await assert.rejects(store.withTenant(A, tx => tx.query("insert into dw.tenant_dek (tenant_id, version, kek_id) values ($1, 9, 'x')", [A])), /permission denied/);
});

test('encryption at rest: PII samples are not stored in plain text', async () => {
  await store.withTenant(A, async tx => {
    const r = await tx.query("select samples_enc from dw.source_column where name = 'NATIONAL_ID'");
    assert.ok(!r.rows[0].samples_enc.toString('latin1').includes('123-45-6789'));
  });
});

test('gates: agent cannot pass fixes/mapping/submit without a person', async () => {
  const r0 = await callTool(store, ctxA(), 'advance_stage', { run_id: runA, stage: 'map' });
  assert.equal(r0.moved, false); assert.equal(r0.waiting_for_gate, 'scope', 'no stage is skipped past an earlier gate');
  await store.withTenant(A, tx => recordApproval(tx, { run_id: runA, gate: 'scope', decided_by: 'approver' }));
  const r1 = await callTool(store, ctxA(), 'advance_stage', { run_id: runA, stage: 'map' });
  assert.equal(r1.moved, false); assert.equal(r1.waiting_for_gate, 'fixes');
  await assert.rejects(store.withTenant(A, tx => recordApproval(tx, { run_id: runA, gate: 'fixes', decided_by: 'approver' })), /errors are still open/);
  await assert.rejects(callTool(store, ctxA(), 'resolve_issue', { run_id: runA, code: 'V-101', kind: 'ignore' }), /cannot be ignored/);
  await callTool(store, ctxA(), 'resolve_issue', { run_id: runA, code: 'V-101', kind: 'auto' });
  // A fix is only a claim until a complete re-validation is saved after it.
  await assert.rejects(store.withTenant(A, tx => tx.query("insert into dw.approval (tenant_id, run_id, gate, decision, decided_by) values ($1,$2,'fixes','approved','x')", [A, runA])), /re-validated/);
  const still = { code: 'V-002', fingerprint: 'Worker|employees|LOOKUP_VALUE|SEX', rule_id: 'LOOKUP_VALUE', object_name: 'Worker', severity: 'error', affected_rows: 1, title: 't', detail: 'd', recommendation: 'r', auto_fixable: true };
  assert.equal((await callTool(store, ctxA(), 'save_issues', { run_id: runA, complete: true, issues: [still] })).resolved, 1); // the date warning is gone
  await assert.rejects(store.withTenant(A, tx => recordApproval(tx, { run_id: runA, gate: 'fixes', decided_by: 'approver' })), /errors are still open/); // the error came back
  assert.equal((await callTool(store, ctxA(), 'save_issues', { run_id: runA, complete: true, issues: [] })).resolved, 1);
  await store.withTenant(A, tx => recordApproval(tx, { run_id: runA, gate: 'fixes', decided_by: 'approver' }));
  assert.equal((await callTool(store, ctxA(), 'advance_stage', { run_id: runA, stage: 'map' })).moved, true);
  assert.equal((await callTool(store, ctxA(), 'check_gate', { run_id: runA, gate: 'fixes' })).approved, true);
});

test('gates: database refuses a submission without a matching approved submit gate', async () => {
  const ins = (approvalId, sha) => store.withTenant(A, tx => tx.query(
    "insert into dw.data_set_submission (tenant_id, run_id, approval_id, transport, zip_sha256) values ($1,$2,$3,'rest',$4)", [A, runA, approvalId, sha]));
  const zipRow = sha => store.withTenant(A, tx => tx.query("insert into dw.hdl_file (tenant_id, run_id, object_name, file_name, line_count, sha256, storage_path) values ($1,$2,'(zip)','x.zip',1,$3,'work/x.zip')", [A, runA, sha]));
  const fixesId = (await callTool(store, ctxA(), 'check_gate', { run_id: runA, gate: 'fixes' })).approval_id;
  await assert.rejects(ins(fixesId, 'abc'), /submit gate not approved/);
  const sub = await store.withTenant(A, tx => recordApproval(tx, { run_id: runA, gate: 'submit', decided_by: 'approver', artifact_sha256: 'abc' }));
  await assert.rejects(ins(sub, 'different'), /hash does not match/);
  await assert.rejects(ins(sub, 'abc'), /not the current HDL output/); // approved, but no such zip was written for this run
  await zipRow('abc');
  await ins(sub, 'abc');
});

test('mapping memory: approved mappings are recalled for the same tenant only', async () => {
  await callTool(store, ctxA(), 'save_mappings', { run_id: runA, object_name: 'Grade', source_path: 'legacy/grades.txt', mappings: [
    { source_field: 'GRADE_CD', target_attribute: 'Grade.GradeCode', transform: 'trim', confidence: 95 },
    { source_field: 'EFF_DT', target_attribute: 'Grade.EffectiveStartDate', transform: 'date', transform_spec: { type: 'date', from: 'YYYYMMDD' }, confidence: 97 },
    { source_field: 'GRADE_NM', target_attribute: 'Grade.GradeName', transform: 'trim', confidence: 95 },
    { source_field: '(constant)', target_attribute: 'Grade.SetCode', transform: 'constant', transform_spec: { type: 'constant', value: 'COMMON' }, confidence: 80 }] });
  await assert.rejects(callTool(store, ctxA(), 'remember_approved_mappings', { run_id: runA }), /not approved/);
  await store.withTenant(A, tx => recordApproval(tx, { run_id: runA, gate: 'mapping', decided_by: 'approver' }));
  await assert.rejects(callTool(store, ctxA(), 'save_mappings', { run_id: runA, object_name: 'Grade', mappings: [] }), /locked/);
  assert.equal((await callTool(store, ctxA(), 'remember_approved_mappings', { run_id: runA })).remembered, 3);
  const hits = await callTool(store, ctxA(), 'search_similar_mappings', { object_name: 'Grade', source_field: 'EFF_DATE' });
  assert.equal(hits[0].target_attribute, 'Grade.EffectiveStartDate'); assert.equal(hits[0].source_field, 'EFF_DATE'); assert.equal(hits[0].remembered_as, 'EFF_DT');
  assert.equal((await callTool(store, ctxB(), 'search_similar_mappings', { object_name: 'Grade', source_field: 'EFF_DATE' })).length, 0);
});

test('memory: recall decrypts content for the owner tenant only', async () => {
  const r = await callTool(store, ctxA(), 'recall_memory', { query: 'legal employer', include_content: true });
  assert.equal(r[0].content, 'full text with E1001');
  assert.equal((await callTool(store, ctxB(), 'recall_memory', { query: 'legal employer' })).length, 0);
});

test('audit: hash chain links every entry', async () => {
  await store.withTenant(A, async tx => {
    const rows = (await tx.query('select prev_hash, hash from dw.audit_log order by id')).rows;
    assert.ok(rows.length >= 5);
    for (let i = 1; i < rows.length; i++) assert.equal(rows[i].prev_hash, rows[i - 1].hash);
  });
});

test('foreign keys: a row cannot reference another tenant\'s parent row', async () => {
  await assert.rejects(store.withTenant(B, tx => tx.query("insert into dw.run_stage_state (run_id, tenant_id, stage, status) values ($1,$2,'closed','pending')", [runA, B])), /foreign key/);
  await assert.rejects(store.withTenant(B, tx => tx.query("insert into dw.approval (tenant_id, run_id, gate, decision, decided_by) values ($1,$2,'submit','approved','x')", [B, runA])), /foreign key/);
});

test('credentials: app role can write but not read Oracle secrets; only the oracle role reads them, per tenant', async () => {
  await store.setOracleConnection(A, { podUrl: 'https://example-test.fa.ocs.oraclecloud.com', environment: 'test', username: 'svc_hdl', secret: 'not-a-real-secret' });
  await assert.rejects(store.withTenant(A, tx => tx.query('select secret_enc from dw.oracle_connection')), /permission denied/);
  assert.equal((await store.withTenant(A, tx => tx.query('select pod_url from dw.oracle_connection'))).rows[0].pod_url, 'https://example-test.fa.ocs.oraclecloud.com');
  const ora = new TenantStore({ pool: createPool({ role: 'oracle', max: 2 }) });
  try {
    const got = await ora.withTenant(A, async tx => { const r = (await tx.query('select username_enc, secret_enc from dw.oracle_connection')).rows[0];
      return [await tx.dec('oracle_connection.username', r.username_enc), await tx.dec('oracle_connection.secret', r.secret_enc)]; });
    assert.deepEqual(got, ['svc_hdl', 'not-a-real-secret']);
    assert.equal((await ora.withTenant(B, tx => tx.query('select count(*)::int n from dw.oracle_connection'))).rows[0].n, 0);
    await assert.rejects(ora.withTenant(A, tx => tx.query('select * from dw.validation_issue')), /permission denied/);
    await assert.rejects(ora.withTenant(A, tx => tx.query('select * from dw.conversation_memory')), /permission denied/);
  } finally { await ora.close(); }
});

test('key rotation: new writes use the new key version; old data still decrypts; KEK rewrap', async () => {
  const C = await store.provisionTenant(`t-c-${sfx}`, 'Rotation tenant');
  const ctx = { tenantId: C, actor: 'rot' };
  await callTool(store, ctx, 'save_memory', { kind: 'note', summary: 'before rotation', content: 'old secret' });
  assert.equal(await store.rotateDek(C), 2);
  await callTool(store, ctx, 'save_memory', { kind: 'note', summary: 'after rotation', content: 'new secret' });
  const blobs = await store.withTenant(C, async tx => (await tx.query('select content_enc from dw.conversation_memory order by created_at')).rows);
  assert.deepEqual(blobs.map(b => keyVersionOf(b.content_enc)), [1, 2]);
  const all = await callTool(store, ctx, 'recall_memory', { query: 'rotation', include_content: true, k: 5 });
  assert.deepEqual(all.map(r => r.content).sort(), ['new secret', 'old secret']);
  const vers = await store.withTenant(C, async tx => (await tx.query('select version, retired_at is not null as retired from dw.tenant_dek order by version')).rows);
  assert.deepEqual(vers, [{ version: 1, retired: true }, { version: 2, retired: false }]);

  // KEK rotation: re-wrap both versions under a new KEK; a store holding only the new KEK reads everything.
  const newKek = new LocalKek(randomBytes(32).toString('hex'), 'local-dev-v2');
  const both = new TenantStore({ kek: newKek, keks: [new LocalKek()] });
  assert.equal(await both.rewrapKeys(C), 2); await both.close();
  const onlyNew = new TenantStore({ kek: newKek });
  assert.equal((await callTool(onlyNew, ctx, 'recall_memory', { query: 'rotation', include_content: true })).filter(r => r.content).length, 2);
  await onlyNew.close();
  const onlyOld = new TenantStore();
  await assert.rejects(callTool(onlyOld, ctx, 'recall_memory', { query: 'rotation', include_content: true }), /KEK local-dev-v2 is not configured/);
  await onlyOld.close();
});

test('settings: safe defaults, audited changes, production loads need the flag', async () => {
  assert.deepEqual(await store.getSettings(A), { allow_raw_pii_to_llm: false, allow_production_loads: false, retention_days: 30, llm_data_region: 'any', require_four_eyes: true, source_system_owner: 'HRC_SQLLOADER' });
  await store.withTenant(A, tx => tx.query("update dw.tenant_settings set retention_days = 60, updated_by = 'admin-a'"));
  const a = await store.withTenant(A, async tx => (await tx.query("select actor, detail from dw.audit_log where action = 'settings.update' order by id desc limit 1")).rows[0]);
  assert.equal(a.actor, 'admin-a'); assert.equal(a.detail.after.retention_days, 60); assert.equal(a.detail.before.retention_days, 30);
  await assert.rejects(store.withTenant(A, tx => tx.query('update dw.tenant_settings set tenant_id = $1', [B])), /permission denied/);

  await store.setOracleConnection(A, { podUrl: 'https://example.fa.ocs.oraclecloud.com', environment: 'production', username: 'u', secret: 's' });
  const sub = await store.withTenant(A, tx => recordApproval(tx, { run_id: runA, gate: 'submit', decided_by: 'approver', artifact_sha256: 'prodzip' }));
  const ins = () => store.withTenant(A, tx => tx.query("insert into dw.data_set_submission (tenant_id, run_id, approval_id, transport, zip_sha256) values ($1,$2,$3,'rest','prodzip')", [A, runA, sub]));
  await store.withTenant(A, tx => tx.query("update dw.hdl_file set superseded_at = now() where run_id = $1", [runA]));
  await store.withTenant(A, tx => tx.query("insert into dw.hdl_file (tenant_id, run_id, object_name, file_name, line_count, sha256, storage_path) values ($1,$2,'(zip)','p.zip',1,'prodzip','work/p.zip')", [A, runA]));
  await assert.rejects(ins(), /production loads are disabled/);
  await store.withTenant(A, tx => tx.query("update dw.tenant_settings set allow_production_loads = true, updated_by = 'admin-a'"));
  await ins();
});

test('mapping gate: only a complete mapping can be approved; approval pins a digest and freezes it; the writer reads only approved mappings', async () => {
  const run = (await callTool(store, ctxA(), 'create_run', { name: 'map test', source_folder: 'legacy' })).id;
  const hooks = runHooks(store, A);
  const save = mappings => callTool(store, ctxA(), 'save_mappings', { run_id: run, object_name: 'Grade', source_path: 'legacy/grades.txt', mappings });
  const code = { source_field: 'GRADE_CD', target_attribute: 'Grade.GradeCode', transform: 'trim', transform_spec: { type: 'trim' }, confidence: 95 };
  await assert.rejects(save([{ ...code, target_attribute: 'Grade.Nope' }]), /not an attribute/);
  await assert.rejects(save([{ ...code, transform_spec: { type: 'date', from: null } }]), /date format not confirmed/);
  await save([code]);
  await assert.rejects(store.withTenant(A, tx => recordApproval(tx, { run_id: run, gate: 'mapping', decided_by: 'approver' })), /required Grade.GradeName has no source/);
  await save([code, { ...code, source_field: 'GRADE_NM', target_attribute: 'Grade.GradeName' },
    { source_field: '(constant)', target_attribute: 'Grade.SetCode', transform: 'constant COMMON', transform_spec: { type: 'constant', value: 'COMMON' }, confidence: 80 },
    { source_field: '(constant)', target_attribute: 'Grade.EffectiveStartDate', transform: 'constant', transform_spec: { type: 'constant', value: '1951/01/01' }, confidence: 80 }]);
  await assert.rejects(hooks.approvedMappings(run), /not approved/);
  await assert.rejects(store.withTenant(A, tx => tx.query("insert into dw.approval (tenant_id, run_id, gate, decision, decided_by) values ($1,$2,'mapping','approved','x')", [A, run])), /digest/);
  await store.withTenant(A, tx => recordApproval(tx, { run_id: run, gate: 'mapping', decided_by: 'approver' }));
  const rows = await hooks.approvedMappings(run);
  assert.equal(rows.length, 4); assert.equal(rows[0].source_path, 'legacy/grades.txt');
  assert.equal((await callTool(store, ctxA(), 'check_gate', { run_id: run, gate: 'mapping' })).artifact_sha256, mappingDigest(rows));
  await assert.rejects(store.withTenant(A, tx => tx.query("update dw.field_mapping set source_field = 'X' where run_id = $1", [run])), /locked/);
  await assert.rejects(store.withTenant(A, tx => tx.query('delete from dw.field_mapping where run_id = $1', [run])), /locked/);
  await assert.rejects(save([code]), /locked/);
  await assert.rejects(runHooks(store, B).approvedMappings(run), /not approved/); // tenant B cannot see A's run
  assert.equal((await callTool(store, ctxA(), 'remember_approved_mappings', { run_id: run })).remembered, 2); // constants are not knowledge
  assert.equal((await callTool(store, ctxA(), 'remember_approved_mappings', { run_id: run })).already, true);
  const hit = (await callTool(store, ctxA(), 'search_similar_mappings', { object_name: 'Grade', source_field: 'GRADE_CD' }))[0];
  assert.equal(hit.source_field, 'GRADE_CD'); assert.equal(hit.target_attribute, 'Grade.GradeCode'); assert.ok(hit.similarity > 0.99);
  const f = { object_name: 'Grade', file_name: 'Grade.dat', line_count: 3, sha256: 'abc', storage_path: `work/${run}/hdl/Grade.dat` };
  await hooks.recordHdl(run, [f]); await hooks.recordHdl(run, [{ ...f, sha256: 'def' }]);
  assert.deepEqual((await store.withTenant(A, tx => tx.query('select sha256 from dw.hdl_file where run_id = $1 and superseded_at is null', [run]))).rows, [{ sha256: 'def' }]);
  assert.equal((await store.withTenant(A, tx => loadMappings(tx, run))).length, 4);
  // Deleting the run is still possible: the freeze does not block erasure.
  await store.withTenant(A, tx => tx.query('delete from dw.migration_run where id = $1', [run]));
  assert.equal((await store.withTenant(A, tx => tx.query('select count(*)::int n from dw.field_mapping where run_id = $1', [run]))).rows[0].n, 0);
});

test('crypto-shred: destroying the key makes encrypted data unreadable', async () => {
  await callTool(store, ctxB(), 'save_memory', { kind: 'note', summary: 'b note', content: 'b secret' });
  await store.shredTenant(B);
  await assert.rejects(callTool(store, ctxB(), 'recall_memory', { query: 'b note', include_content: true }), /key destroyed/);
});

test('sandbox: run folders must be relative', async () => {
  for (const p of ['../other', 'C:/x', '/etc']) await assert.rejects(callTool(store, ctxA(), 'create_run', { name: 'bad run', source_folder: p }), /relative/);
});
});
