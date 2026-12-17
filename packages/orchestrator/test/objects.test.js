// End to end for the wider object set: job history, terminations, positions, job families, addresses, phones,
// contacts, bank accounts, element entries and absences, from legacy files to the mock Oracle pod. Fictional data.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { TenantStore, createPool } from '@datawiz/core';
import { unzip } from '@datawiz/hdl';
import { startMockOracle } from '../../oracle-hcm-mcp/src/mock.js';
import { OracleClient } from '../../oracle-hcm-mcp/src/client.js';
import { addUser, createSession, createApi, listen, contextFactory, oracleToolsetInProcess } from '../src/index.js';

const KEY = randomBytes(32).toString('hex');
const csv = rows => rows.map(r => r.join(',')).join('\n') + '\n';
const FILES = {
  'job_history.csv': csv([['EMPLID', 'FIRST_NAME', 'LAST_NAME', 'HIRE_DT', 'EFFDT', 'ACTION', 'JOBCODE', 'TERMINATION_DT', 'COMPANY', 'BUSINESS_UNIT', 'LEGISLATION'],
    ['K100', 'Asha', 'Rao', '2019-04-01', '2019-04-01', 'HIR', 'JB1', '', 'Northwind Ltd', 'NW-IN', 'IN'],
    ['K100', 'Asha', 'Rao', '2019-04-01', '2021-07-01', 'PRO', 'JB2', '', 'Northwind Ltd', 'NW-IN', 'IN'],
    ['K101', 'Ravi', 'Iyer', '2020-01-15', '2020-01-15', 'HIR', 'JB1', '', 'Northwind Ltd', 'NW-IN', 'IN'],
    ['K101', 'Ravi', 'Iyer', '2020-01-15', '2022-02-01', 'XFR', 'JB3', '', 'Northwind Ltd', 'NW-IN', 'IN'],
    ['K101', 'Ravi', 'Iyer', '2020-01-15', '2023-05-01', 'DTA', 'JB3', '', 'Northwind Ltd', 'NW-IN', 'IN'],
    ['K102', 'Meera', 'Shah', '2018-06-01', '2018-06-01', 'HIR', 'JB2', '2022-12-31', 'Northwind Ltd', 'NW-IN', 'IN']]),
  'job_families.csv': csv([['JOB_FAMILY_CODE', 'JOB_FAMILY_NAME'], ['ENG', 'Engineering'], ['FIN', 'Finance']]),
  'positions.csv': csv([['POSITION_NBR', 'POSITION_TITLE', 'BUSINESS_UNIT', 'JOBCODE', 'DEPTID', 'HEADCOUNT'], ['P-10', 'Lead engineer', 'NW-IN', 'JB2', 'D10', '2'], ['P-11', 'Analyst', 'NW-IN', 'JB1', 'D20', '1']]),
  'home_addresses.csv': csv([['EMPLID', 'ADDRESS1', 'CITY', 'STATE', 'POSTAL', 'COUNTRY', 'EFFDT'],
    ['K100', '12 Lake Road', 'Pune', 'MH', '411001', 'IN', '2019-04-01'], ['K100', '4 Hill View', 'Pune', 'MH', '411045', 'IN', '2023-01-01'], ['K101', '8 Park Street', 'Mumbai', 'MH', '400001', 'IN', '2020-01-15']]),
  'phones.csv': csv([['EMPLID', 'PHONE_TYPE', 'PHONE'], ['K100', 'Mobile', '9800000001'], ['K101', 'Work', '2200000002']]),
  'dependents.csv': csv([['EMPLID', 'DEPENDENT_ID', 'FIRST_NAME', 'LAST_NAME', 'RELATIONSHIP', 'EMERGENCY_CONTACT'], ['K100', '1', 'Kiran', 'Rao', 'Spouse', 'Y'], ['K101', '1', 'Anil', 'Iyer', 'Father', 'N']]),
  'bank_accounts.csv': csv([['EMPLID', 'BANK_NAME', 'BRANCH', 'IFSC', 'ACCOUNT_NO', 'BANK_COUNTRY'], ['K100', 'Example Bank', 'Pune Main', 'EXMP0000001', '000111222333', 'IN']]),
  'earnings.csv': csv([['EMPLID', 'ERNCD', 'EFFDT', 'AMOUNT', 'LDG'], ['K100', 'Car Allowance', '2021-07-01', '1500.00', 'IN LDG'], ['K101', 'Meal Allowance', '2022-02-01', '800', 'IN LDG']]),
  'absences.csv': csv([['EMPLID', 'ABSENCE_TYPE', 'BEGIN_DT', 'END_DT', 'COMPANY'], ['K100', 'Annual Leave', '2023-03-06', '2023-03-10', 'Northwind Ltd'], ['K101', 'Sick Leave', '2023-08-14', '2023-08-14', 'Northwind Ltd']])
};
const EXPECT = { 'job_history.csv': 'Worker', 'job_families.csv': 'JobFamily', 'positions.csv': 'Position', 'home_addresses.csv': 'PersonAddress', 'phones.csv': 'PersonPhone',
  'dependents.csv': 'Contact', 'bank_accounts.csv': 'ExternalBankAccount', 'earnings.csv': 'ElementEntry', 'absences.csv': 'PersonAbsenceEntry' };

describe('wider object set', () => {
  const app = new TenantStore(), ora = new TenantStore({ pool: createPool({ role: 'oracle', max: 3 }) });
  const root = mkdtempSync(join(tmpdir(), 'dw-obj-'));
  let T, mock, server, base, ctx, run, secret;
  const tok = {};
  const api = async (who, method, path, body) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${tok[who]}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json();
    return { status: r.status, error: j.error, body: j };
  };
  const ok = async (...a) => { const r = await api(...a); assert.equal(r.status, 200, `${a[1]} ${a[2]}: ${r.error}`); return r.body; };

  before(async () => {
    T = await app.provisionTenant(`obj-${randomBytes(3).toString('hex')}`, 'Objects tenant');
    mkdirSync(join(root, T, 'legacy'), { recursive: true });
    for (const [n, text] of Object.entries(FILES)) writeFileSync(join(root, T, 'legacy', n), text);
    secret = randomBytes(8).toString('hex');
    mock = await startMockOracle({ username: 'svc_hdl', password: secret });
    process.env.DATAWIZ_ORACLE_MOCK_URL = mock.url;
    await app.setOracleConnection(T, { podUrl: 'https://pod.mock.invalid', environment: 'test', username: 'svc_hdl', secret });
    for (const [who, role] of [['consultant', 'consultant'], ['approver', 'approver']]) {
      const u = await addUser(app, T, { email: `${who}@example.test`, display_name: who, role });
      tok[who] = await createSession(app, T, u.id, KEY);
    }
    ctx = contextFactory({ store: app, dataRoot: root,
      oracleFor: t => oracleToolsetInProcess({ store: ora, tenantId: t, dataRoot: root, clientFactory: c => new OracleClient({ ...c, backoffMs: 1 }) }) });
    server = await listen(createApi({ store: app, sessionKey: KEY, contextFor: ctx.contextFor }));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { server?.close(); await ctx?.close(); await mock?.close(); await ora.close(); await app.close(); delete process.env.DATAWIZ_ORACLE_MOCK_URL; });

  it('recognises each kind of file', async () => {
    const r = await ok('consultant', 'POST', '/api/runs', { name: 'Wider objects', source_folder: 'legacy' });
    run = r.run_id;
    assert.equal(r.waiting_for, 'scope');
    const got = Object.fromEntries(r.review.scope.map(s => [s.path.split('/').pop(), s.object]));
    assert.deepEqual(got, EXPECT);
    await ok('approver', 'POST', `/api/runs/${run}/approvals`, { gate: 'scope' });
  });

  it('validates history without calling repeated workers duplicates, and clears the errors with choices people make', async () => {
    let r = await ok('consultant', 'POST', `/api/runs/${run}/continue`);
    assert.equal(r.waiting_for, 'fixes');
    const errs = r.review.issues.filter(i => i.severity === 'error');
    assert.ok(!errs.some(i => i.rule_id === 'DUPLICATE_KEY'), JSON.stringify(errs.map(i => i.title)));
    for (let round = 0; r.review.open_errors && round < 4; round++) {
      const c = { codes: r.review.issues.filter(i => i.auto_fixable).map(i => i.code), constants: [], exclude_records: [], cell_edits: [], reference_data: {} };
      for (const e of r.review.issues.filter(i => i.severity === 'error' && !i.auto_fixable)) {
        if (e.rule_id === 'REFERENCE_MISSING') c.reference_data[e.ref_key] = e.missing_values; // these already exist in Oracle
        else c.exclude_records.push({ path: e.file_path, records: e.records });
      }
      r = await ok('consultant', 'POST', `/api/runs/${run}/fixes`, { ...c, expected_round: r.review.rounds ?? 0 });
    }
    assert.equal(r.review.open_errors, 0, JSON.stringify(r.review.issues.filter(i => i.severity === 'error').map(i => `${i.object_name}: ${i.title}`)));
    await ok('approver', 'POST', `/api/runs/${run}/approvals`, { gate: 'fixes' });
  });

  it('maps every file, writes the HDL zip and loads every object', async () => {
    let r = await ok('consultant', 'POST', `/api/runs/${run}/continue`);
    assert.equal(r.waiting_for, 'mapping', JSON.stringify(r.review?.problems ?? r));
    await ok('approver', 'POST', `/api/runs/${run}/approvals`, { gate: 'mapping' });
    r = await ok('consultant', 'POST', `/api/runs/${run}/continue`);
    assert.equal(r.waiting_for, 'submit', JSON.stringify(r).slice(0, 2000));
    const res = r.review.results;
    for (const o of Object.values(EXPECT)) assert.ok(res[o]?.written > 0, `${o}: ${JSON.stringify(res[o])}`);
    assert.equal(res.Worker.written, 6, JSON.stringify(res.Worker));
    assert.ok(r.review.unproven.includes('ElementEntry') && !r.review.unproven.includes('Worker'), 'the submit review names layouts not yet proven on a pod');

    const zipRow = await app.withTenant(T, async tx => (await tx.query("select storage_path from dw.hdl_file where run_id = $1 and object_name = '(zip)' and superseded_at is null", [run])).rows[0]);
    const { readFileSync } = await import('node:fs');
    const entries = Object.fromEntries(unzip(readFileSync(join(root, T, zipRow.storage_path))).map(e => [e.name, e.data.toString('utf8')]));
    assert.deepEqual(Object.keys(entries).sort(), ['Contact.dat', 'ElementEntry.dat', 'ExternalBankAccount.dat', 'JobFamily.dat', 'PersonAbsenceEntry.dat', 'Position.dat', 'Worker.dat']);
    const w = entries['Worker.dat'].split('\n');
    assert.equal(w.filter(l => l.startsWith('MERGE|Assignment|') && l.includes('|K101_ASG|')).length, 3, 'three assignment rows for K101');
    assert.equal(w.filter(l => l.startsWith('MERGE|Worker|')).length, 3, 'each person once');
    assert.equal(w.filter(l => l.startsWith('MERGE|PersonAddress|')).length, 3);
    assert.equal(w.filter(l => l.startsWith('MERGE|PersonPhone|')).length, 2);
    assert.ok(w.some(l => l.startsWith('MERGE|WorkRelationship|') && l.includes('|2022/12/31|Y')), 'termination date and flag for K102');
    assert.doesNotMatch(entries['ExternalBankAccount.dat'], /_BANK_000111222333/, 'the account number is not used as a key');

    const zipSha = (await ok('approver', 'GET', `/api/runs/${run}/view`)).review.zip.sha256;
    await ok('approver', 'POST', `/api/runs/${run}/approvals`, { gate: 'submit', expected_sha256: zipSha });
    for (let k = 0; k < 15 && !r.done; k++) r = await ok('consultant', 'POST', `/api/runs/${run}/continue`);
    assert.equal(r.done, true);
    const by = Object.fromEntries(r.results.map(o => [o.object, o]));
    for (const f of ['Worker', 'Position', 'JobFamily', 'Contact', 'ExternalBankAccount', 'ElementEntry', 'PersonAbsenceEntry']) assert.ok(by[f]?.loaded > 0 && by[f].failed === 0, `${f}: ${JSON.stringify(r.results)}`);
  });
});
