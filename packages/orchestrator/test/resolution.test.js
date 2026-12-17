// Load-error resolution (D-051): Oracle refuses some positions; DataWiz reads the messages, looks the right values up
// (read-only) in the pod, proposes corrections, and a correction run loads only the corrected records. Fictional data.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { TenantStore, createPool } from '@datawiz/core';
import { startMockOracle } from '../../oracle-hcm-mcp/src/mock.js';
import { OracleClient } from '../../oracle-hcm-mcp/src/client.js';
import { addUser, createSession, createApi, listen, contextFactory, oracleToolsetInProcess } from '../src/index.js';

const KEY = randomBytes(32).toString('hex');
const POSITIONS = ['POSITION_CODE,POSITION_NAME,BUSINESS_UNIT,JOBCODE,DEPTID,LOCATION,LOCATION_SET,HEADCOUNT',
  'SK_1,Analyst,NW-IN,ENG,D10,PUNE01,IGT_IND_RDS,1', 'SK_2,Lead,NW-IN,ENGG,D10,PUNE01,COMMON,1', 'SK_3,Manager,NW-IN,ENG,D20,MUM01,COMMON,1'].join('\n') + '\n';
const SET_MSG = 'You need to enter a valid value for the LocationSetId attribute. The current values are IGT_IND_RDS.';
const JOB_MSG = 'You need to enter a valid value for the JobId attribute. The current values are ENGG.';

describe('load-error resolution', () => {
  const app = new TenantStore(), ora = new TenantStore({ pool: createPool({ role: 'oracle', max: 3 }) });
  const root = mkdtempSync(join(tmpdir(), 'dw-res-'));
  let T, mock, server, base, ctx, run, fix;
  const tok = {};
  const api = async (who, method, path, body) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${tok[who]}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json();
    return { status: r.status, error: j.error, body: j };
  };
  const ok = async (...a) => { const r = await api(...a); assert.equal(r.status, 200, `${a[1]} ${a[2]}: ${r.error}`); return r.body; };
  // Drive a run through every gate to the end, approving as the approver.
  async function finish(id) {
    let r = await ok('consultant', 'POST', `/api/runs/${id}/continue`);
    for (let k = 0; k < 30 && !r.done; k++) {
      if (r.waiting_for === 'scope' || r.waiting_for === 'mapping') { await ok('approver', 'POST', `/api/runs/${id}/approvals`, { gate: r.waiting_for }); }
      else if (r.waiting_for === 'fixes') {
        if (r.review.open_errors) { r = await ok('consultant', 'POST', `/api/runs/${id}/fixes`, { codes: r.review.issues.filter(i => i.auto_fixable).map(i => i.code), expected_round: r.review.rounds ?? 0 }); continue; }
        await ok('approver', 'POST', `/api/runs/${id}/approvals`, { gate: 'fixes' });
      } else if (r.waiting_for === 'submit') await ok('approver', 'POST', `/api/runs/${id}/approvals`, { gate: 'submit', expected_sha256: r.review.zip.sha256 });
      r = await ok('consultant', 'POST', `/api/runs/${id}/continue`);
    }
    assert.equal(r.done, true, JSON.stringify(r).slice(0, 800));
    return r;
  }

  before(async () => {
    T = await app.provisionTenant(`res-${randomBytes(3).toString('hex')}`, 'Resolution tenant');
    mkdirSync(join(root, T, 'legacy'), { recursive: true });
    writeFileSync(join(root, T, 'legacy', 'positions.csv'), POSITIONS);
    const secret = randomBytes(8).toString('hex');
    mock = await startMockOracle({ username: 'svc_hdl', password: secret,
      reference: { locationsV2: [{ LocationCode: 'PUNE01', LocationName: 'Pune', SetCode: 'COMMON' }, { LocationCode: 'MUM01', LocationName: 'Mumbai', SetCode: 'COMMON' }],
        jobs: [{ JobCode: 'ENG', Name: 'Engineer', SetCode: 'COMMON' }, { JobCode: 'FIN', Name: 'Finance', SetCode: 'COMMON' }] },
      failRule: (object, rootKey, lines) => object !== 'Position' ? null : lines.some(l => l?.includes('|IGT_IND_RDS|')) ? SET_MSG : lines.some(l => l?.includes('|ENGG|')) ? JOB_MSG : null });
    process.env.DATAWIZ_ORACLE_MOCK_URL = mock.url;
    await app.setOracleConnection(T, { podUrl: 'https://pod.mock.invalid', environment: 'test', username: 'svc_hdl', secret });
    for (const [who, role] of [['consultant', 'consultant'], ['approver', 'approver'], ['viewer', 'viewer']]) {
      const u = await addUser(app, T, { email: `${who}@example.test`, display_name: who, role });
      tok[who] = await createSession(app, T, u.id, KEY);
    }
    await app.withTenant(T, tx => tx.query('update dw.tenant_settings set require_four_eyes = false'));
    ctx = contextFactory({ store: app, dataRoot: root,
      oracleFor: t => oracleToolsetInProcess({ store: ora, tenantId: t, dataRoot: root, clientFactory: c => new OracleClient({ ...c, backoffMs: 1 }) }) });
    server = await listen(createApi({ store: app, sessionKey: KEY, contextFor: ctx.contextFor, dataRoot: root }));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { server?.close(); await ctx?.close(); await mock?.close(); await ora.close(); await app.close(); delete process.env.DATAWIZ_ORACLE_MOCK_URL; });

  it('checks the file against the instance first: a job the pod does not have is caught before anything is sent', async () => {
    const id = (await ok('consultant', 'POST', '/api/runs', { name: 'Positions checked', source_folder: 'legacy' })).run_id;
    let r = await ok('consultant', 'POST', `/api/runs/${id}/continue`);
    for (let k = 0; k < 10 && r.waiting_for !== 'fixes'; k++) {
      if (r.waiting_for === 'scope') await ok('approver', 'POST', `/api/runs/${id}/approvals`, { gate: 'scope' });
      r = await ok('consultant', 'POST', `/api/runs/${id}/continue`);
    }
    const job = r.review.issues.find(i => i.rule_id === 'NOT_IN_ORACLE' && i.column === 'JOBCODE');
    assert.ok(job, JSON.stringify(r.review.issues.map(i => i.rule_id + ':' + i.column)));
    assert.deepEqual(job.missing_values, ['ENGG']); assert.deepEqual(job.records, [2]);
    assert.equal(job.closest.ENGG, 'ENG', 'the closest job is suggested');
    assert.deepEqual(job.options, ['ENG', 'FIN'], 'and the instance\'s jobs are offered');
    assert.ok(!r.review.issues.some(i => i.rule_id === 'NOT_IN_ORACLE' && i.column === 'LOCATION'), 'locations the pod has pass');
    const again = await ok('consultant', 'POST', `/api/runs/${id}/recheck`);
    assert.ok(again.issues >= 1, 'checked again at the fixes step');
  });

  it('loads, and Oracle refuses the records with a wrong set code or job', async () => {
    process.env.DATAWIZ_CHECK_ON_POD = 'off'; // as if the values had not been checked first
    run = (await ok('consultant', 'POST', '/api/runs', { name: 'Positions', source_folder: 'legacy' })).run_id;
    const r = await finish(run).finally(() => delete process.env.DATAWIZ_CHECK_ON_POD);
    const pos = r.results.find(o => o.object === 'Position');
    assert.equal(pos.loaded, 1); assert.equal(pos.failed, 2);
  });

  it('lets people who work on runs download the HDL zip that was loaded, and records it', async () => {
    assert.equal((await fetch(`${base}/api/runs/${run}/hdl.zip`, { headers: { authorization: `Bearer ${tok.viewer}` } })).status, 403);
    const r = await fetch(`${base}/api/runs/${run}/hdl.zip`, { headers: { authorization: `Bearer ${tok.consultant}` } });
    assert.equal(r.status, 200, await r.clone().text()); assert.equal(r.headers.get("content-type"), "application/zip");
    assert.match(r.headers.get('content-disposition'), /attachment; filename="DataWiz_[0-9a-f]{8}\.zip"/);
    const buf = Buffer.from(await r.arrayBuffer()); assert.equal(buf.subarray(0, 2).toString(), 'PK');
    const logged = await app.withTenant(T, async tx => (await tx.query("select 1 from dw.audit_log where action = 'hdl.downloaded' and target = $1", [run])).rowCount);
    assert.equal(logged, 1);
  });

  it('proposes corrections from the values Oracle holds, without changing anything', async () => {
    assert.equal((await api('viewer', 'GET', `/api/runs/${run}/resolution`)).status, 403, 'viewers cannot ask for corrections');
    const before = mock.state.calls.length;
    fix = await ok('consultant', 'GET', `/api/runs/${run}/resolution`);
    assert.equal(fix.failed, 2); assert.deepEqual(fix.unmatched, []);
    const set = fix.proposals.find(p => p.attribute === 'Position.LocationSetCode'), job = fix.proposals.find(p => p.attribute === 'Position.JobCode');
    assert.deepEqual([set.keys, set.current, set.suggestion], [['SK_1'], 'IGT_IND_RDS', 'COMMON']);
    assert.match(set.explanation, /PUNE01 belongs to set COMMON/);
    assert.deepEqual([job.keys, job.current, job.suggestion], [['SK_2'], 'ENGG', 'ENG']);
    assert.deepEqual(job.options, ['ENG', 'FIN']);
    const calls = mock.state.calls.slice(before);
    assert.ok(calls.length && calls.every(c => c.startsWith('GET ')), 'only reads on the pod');
  });

  it('starts a correction run with only the corrected records, and they load', async () => {
    assert.equal((await api('consultant', 'POST', `/api/runs/${run}/corrections`, { changes: [] })).status, 400);
    const c = await ok('consultant', 'POST', `/api/runs/${run}/corrections`, { changes: fix.proposals.map(p => ({ object: p.object, attribute: p.attribute, value: p.suggestion, keys: p.keys })) });
    assert.match(c.folder, /^files-\d{8}-\d{6}-[0-9a-f]{4}$/);
    const dir = join(root, T, c.folder), csv = readFileSync(join(dir, readdirSync(dir)[0]), 'utf8').trim().split(/\r?\n/);
    assert.equal(csv.length, 3, 'header and the two refused records only');
    assert.ok(csv[1].includes('SK_1') && csv[1].includes(',COMMON,') && csv[2].includes('SK_2') && csv[2].includes(',ENG,'));
    assert.match(readFileSync(join(root, T, 'legacy', 'positions.csv'), 'utf8'), /IGT_IND_RDS/, 'the original file is unchanged');
    const r = await finish(c.run_id);
    const pos = r.results.find(o => o.object === 'Position');
    assert.deepEqual([pos.loaded, pos.failed], [2, 0]);
  });
});
