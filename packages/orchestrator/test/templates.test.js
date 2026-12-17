// Business objects from Oracle HDL templates (D-049): an admin adds a template, a file for that object is recognised,
// mapped, written in the template's layout and loaded into the mock pod. Fictional template and data.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { TenantStore, createPool } from '@datawiz/core';
import { unzip, zip } from '@datawiz/hdl';
import { startMockOracle } from '../../oracle-hcm-mcp/src/mock.js';
import { OracleClient } from '../../oracle-hcm-mcp/src/client.js';
import { addUser, createSession, createApi, listen, contextFactory, oracleToolsetInProcess } from '../src/index.js';

const KEY = randomBytes(32).toString('hex');
// A two-component template shaped like the ones Oracle generates (names here are illustrative).
const TEMPLATE = ['COMMENT generated file template', 'SET PURGE_FUTURE_CHANGES N',
  'METADATA|TestAccrualBalance|SourceSystemOwner|SourceSystemId|PersonNumber|PlanName|LegalEmployerName|BalanceDate|Units',
  'METADATA|TestAccrualAdjustment|SourceSystemOwner|SourceSystemId|PersonNumber|PlanName|AdjustmentReason|Units', ''].join('\n');
const ACCRUALS = ['EMPLID,PLAN_NAME,LEGAL_EMPLOYER,BALANCE_DATE,UNITS,ADJUSTMENT_REASON',
  'K100,Annual Leave Plan,Northwind Ltd,2024-12-31,12.5,', 'K101,Annual Leave Plan,Northwind Ltd,2024-12-31,8,Carry over'].join('\n') + '\n';

describe('objects from Oracle templates', () => {
  const app = new TenantStore(), ora = new TenantStore({ pool: createPool({ role: 'oracle', max: 3 }) });
  const root = mkdtempSync(join(tmpdir(), 'dw-tpl-'));
  let T, U, mock, server, base, ctx, run;
  const tok = {};
  const api = async (who, method, path, body) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${tok[who]}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json();
    return { status: r.status, error: j.error, body: j };
  };
  const ok = async (...a) => { const r = await api(...a); assert.equal(r.status, 200, `${a[1]} ${a[2]}: ${r.error}`); return r.body; };

  before(async () => {
    T = await app.provisionTenant(`tpl-${randomBytes(3).toString('hex')}`, 'Template tenant');
    U = await app.provisionTenant(`tpl-u-${randomBytes(3).toString('hex')}`, 'Other tenant');
    mkdirSync(join(root, T, 'legacy'), { recursive: true });
    writeFileSync(join(root, T, 'legacy', 'accrual_balances.csv'), ACCRUALS);
    const secret = randomBytes(8).toString('hex');
    mock = await startMockOracle({ username: 'svc_hdl', password: secret });
    process.env.DATAWIZ_ORACLE_MOCK_URL = mock.url;
    await app.setOracleConnection(T, { podUrl: 'https://pod.mock.invalid', environment: 'test', username: 'svc_hdl', secret });
    for (const [who, role, t] of [['admin', 'admin', T], ['consultant', 'consultant', T], ['approver', 'approver', T], ['outsider', 'admin', U]]) {
      const u = await addUser(app, t, { email: `${who}@example.test`, display_name: who, role });
      tok[who] = await createSession(app, t, u.id, KEY);
    }
    ctx = contextFactory({ store: app, dataRoot: root,
      oracleFor: t => oracleToolsetInProcess({ store: ora, tenantId: t, dataRoot: root, clientFactory: c => new OracleClient({ ...c, backoffMs: 1 }) }) });
    server = await listen(createApi({ store: app, sessionKey: KEY, contextFor: ctx.contextFor }));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { server?.close(); await ctx?.close(); await mock?.close(); await ora.close(); await app.close(); delete process.env.DATAWIZ_ORACLE_MOCK_URL; });

  it('lets only admins add templates, and refuses files that are not templates or replace built-in objects', async () => {
    assert.equal((await api('consultant', 'POST', '/api/settings/objects', { file_name: 'TestAccrualBalance.dat', content: TEMPLATE })).status, 403);
    assert.equal((await api('admin', 'POST', '/api/settings/objects', { file_name: 'notes.txt', content: TEMPLATE })).status, 400);
    assert.equal((await api('admin', 'POST', '/api/settings/objects', { file_name: 'Leave.dat', content: 'SET X\nMERGE|A|b\n' })).status, 400);
    assert.equal((await api('admin', 'POST', '/api/settings/objects', { file_name: 'Worker.dat', content: 'METADATA|Worker|PersonNumber\n' })).status, 409);
    const z = zip([{ name: 'TestAccrualBalance.dat', data: TEMPLATE }]);
    const r = await ok('admin', 'POST', '/api/settings/objects', { file_name: 'templates.zip', content_base64: z.toString('base64') });
    assert.deepEqual(r.added.map(a => [a.name, a.components.map(c => `${c.name}:${c.attributes}`)]), [['TestAccrualBalance', ['TestAccrualBalance:5', 'TestAccrualAdjustment:4']]]);
    const list = await ok('consultant', 'GET', '/api/settings/objects');
    assert.ok(list.builtin.some(o => o.name === 'Worker' && o.proven) && list.builtin.some(o => o.name === 'ElementEntry' && !o.proven));
    assert.deepEqual(list.templates.map(t => t.name), ['TestAccrualBalance']);
    assert.deepEqual((await ok('outsider', 'GET', '/api/settings/objects')).templates, [], 'another project does not see it');
  });

  it('recognises, maps, writes in the template layout and loads the file', async () => {
    let r = await ok('consultant', 'POST', '/api/runs', { name: 'Accruals', source_folder: 'legacy' });
    run = r.run_id;
    assert.deepEqual(r.review.scope.map(s => s.object), ['TestAccrualBalance']);
    assert.equal((await api('admin', 'DELETE', '/api/settings/objects?name=TestAccrualBalance')).status, 409, 'kept while a migration uses it');
    await ok('approver', 'POST', `/api/runs/${run}/approvals`, { gate: 'scope' });
    r = await ok('consultant', 'POST', `/api/runs/${run}/continue`);
    assert.equal(r.waiting_for, 'fixes');
    if (r.review.open_errors) r = await ok('consultant', 'POST', `/api/runs/${run}/fixes`, { codes: r.review.issues.filter(i => i.auto_fixable).map(i => i.code), expected_round: 0 });
    assert.equal(r.review.open_errors, 0, JSON.stringify(r.review.issues.map(i => i.title)));
    await ok('approver', 'POST', `/api/runs/${run}/approvals`, { gate: 'fixes' });
    r = await ok('consultant', 'POST', `/api/runs/${run}/continue`);
    assert.equal(r.waiting_for, 'mapping');
    const by = Object.fromEntries(r.review.mappings.map(m => [m.target_attribute, m.source_field]));
    assert.equal(by['TestAccrualBalance.PersonNumber'], 'EMPLID'); assert.equal(by['TestAccrualAdjustment.PersonNumber'], 'EMPLID', 'one column feeds the same attribute in each component');
    assert.equal(by['TestAccrualAdjustment.AdjustmentReason'], 'ADJUSTMENT_REASON');
    await ok('approver', 'POST', `/api/runs/${run}/approvals`, { gate: 'mapping' });
    r = await ok('consultant', 'POST', `/api/runs/${run}/continue`);
    assert.equal(r.waiting_for, 'submit', JSON.stringify(r).slice(0, 1500));
    assert.equal(r.review.results.TestAccrualBalance.written, 2);
    assert.deepEqual(r.review.unproven, ['TestAccrualBalance']);

    const zipRow = await app.withTenant(T, async tx => (await tx.query("select storage_path from dw.hdl_file where run_id = $1 and object_name = '(zip)' and superseded_at is null", [run])).rows[0]);
    const dat = unzip(readFileSync(join(root, T, zipRow.storage_path))).find(e => e.name === 'TestAccrualBalance.dat').data.toString('utf8').trim().split('\n');
    assert.deepEqual(dat, [
      'METADATA|TestAccrualBalance|PersonNumber|PlanName|LegalEmployerName|BalanceDate|Units',
      'MERGE|TestAccrualBalance|K100|Annual Leave Plan|Northwind Ltd|2024/12/31|12.5',
      'MERGE|TestAccrualBalance|K101|Annual Leave Plan|Northwind Ltd|2024/12/31|8',
      'METADATA|TestAccrualAdjustment|PersonNumber|PlanName|AdjustmentReason|Units',
      'MERGE|TestAccrualAdjustment|K100|Annual Leave Plan||12.5',
      'MERGE|TestAccrualAdjustment|K101|Annual Leave Plan|Carry over|8'], 'no SourceSystemId columns when none is mapped: Oracle matches on user keys');

    const zipSha = (await ok('approver', 'GET', `/api/runs/${run}/view`)).review.zip.sha256;
    await ok('approver', 'POST', `/api/runs/${run}/approvals`, { gate: 'submit', expected_sha256: zipSha });
    for (let k = 0; k < 15 && !r.done; k++) r = await ok('consultant', 'POST', `/api/runs/${run}/continue`);
    assert.equal(r.done, true);
    const res = r.results.find(o => o.object === 'TestAccrualBalance');
    assert.equal(res.loaded, 2); assert.equal(res.failed, 0);
  });
});
