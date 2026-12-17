// oracle-hcm-mcp against the mock Oracle pod, with the real database (roles, RLS, triggers).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TenantStore, createPool, recordApproval } from '@datawiz/core';
import { zip } from '@datawiz/hdl';
import { callTool } from '../../store-mcp/src/tools.js';
import { runHooks } from '../../files-mcp/src/runstore.js';
import { startMockOracle } from '../src/mock.js';
import { createOracleTools, callOracleTool, maskMessage } from '../src/tools.js';
import { OracleClient } from '../src/client.js';

const WORKER = `METADATA|Worker|SourceSystemOwner|SourceSystemId|PersonNumber|EffectiveStartDate|StartDate|ActionCode
MERGE|Worker|DATAWIZ|E1001|E1001|2020/01/01|2020/01/01|HIRE
MERGE|Worker|DATAWIZ|E1002|E1002|2020/01/01|2020/01/01|HIRE
MERGE|Worker|DATAWIZ|E1003|E1003|2020/01/01|2020/01/01|HIRE
METADATA|PersonName|SourceSystemOwner|SourceSystemId|PersonId(SourceSystemId)|EffectiveStartDate|LegislationCode|LastName
MERGE|PersonName|DATAWIZ|E1001_NAME|E1001|2020/01/01|US|Li
MERGE|PersonName|DATAWIZ|E1002_NAME|E1002|2020/01/01|US|Ng
MERGE|PersonName|DATAWIZ|E1003_NAME|E1003|2020/01/01|US|Rao
`;
const SALARY = `METADATA|Salary|SourceSystemOwner|SourceSystemId|AssignmentNumber|SalaryBasisName|DateFrom|SalaryAmount
MERGE|Salary|DATAWIZ|E1001_SAL_20200101|EE1001|Annual|2020/01/01|1000
MERGE|Salary|DATAWIZ|E1003_SAL_20200101|EE1003|Annual|2020/01/01|2000
`;
const SECRET = `pw-${randomBytes(6).toString('hex')}`; // test value for the mock only

describe('oracle-hcm-mcp', () => {
  const app = new TenantStore();
  const ora = new TenantStore({ pool: createPool({ role: 'oracle', max: 3 }) });
  const root = mkdtempSync(join(tmpdir(), 'dw-ora-'));
  let A, B, rest, soap, toolsA, toolsB;
  const fast = c => new OracleClient({ ...c, backoffMs: 1 });

  // A run with HDL written and (optionally) the submit gate approved for it.
  async function preparedRun(name, { approve = true } = {}) {
    const run = (await callTool(app, { tenantId: A, actor: 't' }, 'create_run', { name, source_folder: 'legacy' })).id;
    const z = zip([{ name: 'Worker.dat', data: WORKER }, { name: 'Salary.dat', data: SALARY }]);
    const rel = `work/${run}/hdl/DataWiz_${run.slice(0, 8)}.zip`;
    mkdirSync(join(root, A, `work/${run}/hdl`), { recursive: true });
    writeFileSync(join(root, A, rel), z);
    const sha = createHash('sha256').update(z).digest('hex');
    await runHooks(app, A).recordHdl(run, [{ object_name: '(zip)', file_name: rel.split('/').pop(), line_count: 12, sha256: sha, storage_path: rel }]);
    if (approve) await app.withTenant(A, tx => recordApproval(tx, { run_id: run, gate: 'submit', decided_by: 'approver', artifact_sha256: sha }));
    return { run, rel };
  }
  async function untilFinished(tools, run) {
    const seen = [];
    for (let k = 0; k < 20; k++) { const p = await callOracleTool(tools, 'get_status', { run_id: run }); seen.push(p); if (p.finished) return seen; }
    throw new Error('load never finished');
  }

  before(async () => {
    const sfx = randomBytes(4).toString('hex');
    A = await app.provisionTenant(`ora-a-${sfx}`, 'Oracle tenant A');
    B = await app.provisionTenant(`ora-b-${sfx}`, 'Oracle tenant B');
    rest = await startMockOracle({ username: 'svc_hdl', password: SECRET, failKeys: { Worker: { E1002: 'Person number "E1002" already exists for date of birth "1990/01/01" (national id 123456789).' } } });
    soap = await startMockOracle({ username: 'svc_hdl', password: SECRET, restDisabled: true, failKeys: { Worker: { E1002: 'duplicate' } } });
    process.env.DATAWIZ_ORACLE_MOCK_URL = rest.url;
    await app.setOracleConnection(A, { podUrl: 'https://pod.mock.invalid', environment: 'test', username: 'svc_hdl', secret: SECRET });
    toolsA = createOracleTools({ store: ora, tenantId: A, dataRoot: root, clientFactory: fast });
    toolsB = createOracleTools({ store: ora, tenantId: B, dataRoot: root, clientFactory: fast });
  });
  after(async () => { await rest.close(); await soap.close(); await ora.close(); await app.close(); delete process.env.DATAWIZ_ORACLE_MOCK_URL; });

  it('connects with the stored integration user and never reveals the secret', async () => {
    assert.deepEqual(await callOracleTool(toolsA, 'test_connection', {}), { ok: true, pod_url: 'https://pod.mock.invalid', environment: 'test' });
    await app.setOracleConnection(B, { podUrl: 'https://pod.mock.invalid', environment: 'test', username: 'svc_hdl', secret: 'wrong' });
    const err = await callOracleTool(toolsB, 'test_connection', {}).catch(e => e);
    assert.match(err.message, /refused the credentials/); assert.doesNotMatch(err.message + JSON.stringify(err), /wrong|svc_hdl/);
    assert.throws(() => new OracleClient({ podUrl: 'http://pod.example.com', username: 'u', secret: 's' }), /https/);
    assert.throws(() => new OracleClient({ podUrl: 'https://pod.mock.invalid', username: 'u', secret: 's', env: { DATAWIZ_ORACLE_MOCK_URL: 'http://evil.example.com:80' } }), /local http/);
  });

  it('refuses to submit without the approval, or when the zip on disk was changed', async () => {
    const { run } = await preparedRun('no approval', { approve: false });
    await assert.rejects(callOracleTool(toolsA, 'submit_hdl', { run_id: run }), /submit gate is not approved/);
    const t = await preparedRun('tampered');
    appendFileSync(join(root, A, t.rel), 'x');
    await assert.rejects(callOracleTool(toolsA, 'submit_hdl', { run_id: t.run }), /does not match the approved file/);
    assert.ok(!rest.state.calls.some(c => c.includes('uploadFile')), 'nothing was sent to Oracle');
  });

  it('submits over REST, tracks progress per object, and reports record results with masked messages', async () => {
    const { run } = await preparedRun('rest load');
    const s = await callOracleTool(toolsA, 'submit_hdl', { run_id: run });
    assert.equal(s.transport, 'rest'); assert.deepEqual(s.objects, [{ object: 'Worker', records: 3 }, { object: 'Salary', records: 2 }]);
    assert.equal((await callOracleTool(toolsA, 'submit_hdl', { run_id: run })).already_submitted, true, 'a second call does not upload again');
    assert.equal(rest.state.calls.filter(c => c.endsWith('/action/uploadFile')).length, 1);

    const seen = await untilFinished(toolsA, run);
    assert.ok(seen.some(p => !p.finished && p.percent < 100), 'progress is reported before the end');
    const last = seen.at(-1);
    assert.equal(last.status, 'completed_with_errors'); assert.equal(last.percent, 100);
    assert.deepEqual(last.objects.find(o => o.object === 'Worker'), { object: 'Worker', total: 3, loaded: 2, failed: 1, remaining: 0, percent: 100, phase: 'done' });

    const r = await callOracleTool(toolsA, 'get_results', { run_id: run });
    assert.deepEqual(r.objects.map(o => [o.object, o.loaded, o.failed, o.record_detail]), [['Salary', 2, 0, true], ['Worker', 2, 1, true]]);
    const failed = r.records.filter(x => x.status === 'failed');
    assert.equal(failed.length, 1); assert.equal(failed[0].key, 'E1002');
    assert.doesNotMatch(failed[0].message, /1990|123456789/, 'personal values in Oracle messages are hidden');
    assert.equal((await callOracleTool(toolsA, 'get_results', { run_id: run, status: 'loaded', object_name: 'Worker' })).records.map(x => x.key).join(), 'E1001,E1003');
    // Messages are stored encrypted; nothing readable at rest.
    const raw = await ora.withTenant(A, tx => tx.query("select message_enc from dw.record_result where source_key = 'E1002'"));
    assert.ok(!raw.rows[0].message_enc.toString('latin1').includes('already exists'));
  });

  it('falls back to SOAP when the REST resource is not available, with counts per object', async () => {
    process.env.DATAWIZ_ORACLE_MOCK_URL = soap.url;
    try {
      const { run } = await preparedRun('soap load');
      const s = await callOracleTool(toolsA, 'submit_hdl', { run_id: run });
      assert.equal(s.transport, 'soap');
      assert.ok(soap.state.calls.includes('POST /idcws/GenericSoapPort'));
      const last = (await untilFinished(toolsA, run)).at(-1);
      assert.equal(last.status, 'completed_with_errors');
      const r = await callOracleTool(toolsA, 'get_results', { run_id: run });
      const w = r.objects.find(o => o.object === 'Worker'), sal = r.objects.find(o => o.object === 'Salary');
      assert.equal(w.failed, 1); assert.equal(w.record_detail, false, 'SOAP gives counts only, so records are not guessed');
      assert.equal(sal.record_detail, true); // nothing failed, so every record loaded
    } finally { process.env.DATAWIZ_ORACLE_MOCK_URL = rest.url; }
  });

  it('lets only one of two concurrent submit calls upload, and never duplicates results', async () => {
    const { run } = await preparedRun('concurrent');
    const before = rest.state.calls.filter(c => c.endsWith('/action/uploadFile')).length;
    const both = await Promise.all([callOracleTool(toolsA, 'submit_hdl', { run_id: run }), callOracleTool(toolsA, 'submit_hdl', { run_id: run })]);
    assert.equal(rest.state.calls.filter(c => c.endsWith('/action/uploadFile')).length - before, 1);
    assert.equal(both.filter(b => b.already_submitted).length, 1);
    await untilFinished(toolsA, run);
    await Promise.all([callOracleTool(toolsA, 'get_results', { run_id: run }), callOracleTool(toolsA, 'get_results', { run_id: run })]);
    const n = await ora.withTenant(A, tx => tx.query('select count(*)::int n from dw.record_result r join dw.data_set_submission s on s.id = r.submission_id where s.run_id = $1', [run]));
    assert.equal(n.rows[0].n, 5);
    await assert.rejects(ora.withTenant(A, tx => tx.query("update dw.data_set_submission set zip_sha256 = 'other' where run_id = $1", [run])), /cannot be changed/);
  });

  it('when Oracle does not answer the create call, a retry resumes the load it started instead of loading twice', async () => {
    const m = await startMockOracle({ username: 'svc_hdl', password: SECRET, dropCreateOnce: true });
    process.env.DATAWIZ_ORACLE_MOCK_URL = m.url;
    try {
      const { run } = await preparedRun('unanswered');
      await assert.rejects(callOracleTool(toolsA, 'submit_hdl', { run_id: run }), /did not answer whether the load started/);
      const r = await callOracleTool(toolsA, 'submit_hdl', { run_id: run });
      assert.equal(r.resumed, true);
      assert.equal(m.state.sets.size, 1, 'one data set in Oracle'); assert.equal(m.state.calls.filter(c => c.endsWith('/action/uploadFile')).length, 1);
      assert.equal((await untilFinished(toolsA, run)).at(-1).status, 'completed');
    } finally { process.env.DATAWIZ_ORACLE_MOCK_URL = rest.url; await m.close(); }
  });

  it('falls back to SOAP when REST upload works but creating the data set is not permitted, and keeps Oracle\'s reason', async () => {
    const m = await startMockOracle({ username: 'svc_hdl', password: SECRET, restCreateForbidden: true });
    process.env.DATAWIZ_ORACLE_MOCK_URL = m.url;
    try {
      const { run } = await preparedRun('rest create forbidden');
      assert.equal((await callOracleTool(toolsA, 'submit_hdl', { run_id: run })).transport, 'soap');
      const c = new OracleClient({ podUrl: 'https://pod.mock.invalid', username: 'svc_hdl', secret: SECRET, backoffMs: 1 });
      await assert.rejects(c.rest.createDataSet('x'), /privilege HRC_CREATE_FILE_DATA_SET_USING_REST_PRIV/);
      await assert.rejects(c.soap.createDataSet('nope'), /SOAP fault \(Oracle: unknown content id\)/);
    } finally { process.env.DATAWIZ_ORACLE_MOCK_URL = rest.url; await m.close(); }
    assert.throws(() => new OracleClient({ podUrl: 'https://evil.example.com', username: 'u', secret: 's' }), /not an Oracle Cloud host/);
    assert.ok(new OracleClient({ podUrl: 'https://abcd-test.fa.ocs.oraclecloud.com', username: 'u', secret: 's' }).base.endsWith('oraclecloud.com'));
    assert.throws(() => new OracleClient({ podUrl: 'https://pod.mock.invalid', environment: 'production', username: 'u', secret: 's' }), /cannot be a production/);
  });

  it('keeps tenants apart', async () => {
    const { run } = await preparedRun('isolation');
    await assert.rejects(callOracleTool(toolsB, 'submit_hdl', { run_id: run }), /no HDL zip/);
    await assert.rejects(callOracleTool(toolsB, 'get_status', { run_id: run }), /nothing has been submitted/);
    assert.equal(maskMessage('Value "Jane" for a@b.com id 123456789'), 'Value "…" for …@… id #…');
  });
});
