import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Catalog, parseDate, toHdlDate, applyFixes, hdlEscape, validate, parseNumber, proposeMappings, checkMappings, writeHdl } from '@datawiz/hdl';
import { profileTable } from '../../files-mcp/src/profile.js';
import { buildLegacyFolder } from '../../files-mcp/test/fixtures.js';
import { Sandbox } from '../../files-mcp/src/sandbox.js';
import { createFileTools, callFileTool } from '../../files-mcp/src/tools.js';

const tenant = '7a1c3e55-0b2d-4f6e-9c8a-1d2e3f4a5b6c';
const RUN = '0f8b2d34-1c2e-4c0a-9a55-2f9b8a7d6e10';
const FILES = [['locations.xml', 'Location'], ['grades.txt', 'Grade'], ['job_codes.xlsx', 'Job'], ['departments.json', 'Department'],
  ['employees.csv', 'Worker'], ['comp_history.csv', 'Salary'], ['bank_details.csv', 'PersonalPaymentMethod']].map(([p, o]) => ({ path: `legacy/${p}`, object: o }));

describe('hdl', () => {
  it('parses legacy dates and rejects impossible ones', () => {
    assert.equal(toHdlDate(parseDate('04/05/1988', 'DD/MM/YYYY')), '1988/05/04');
    assert.equal(toHdlDate(parseDate('04/05/1988', 'MM/DD/YYYY')), '1988/04/05');
    assert.equal(parseDate('31/02/2020', 'DD/MM/YYYY'), null);
    assert.equal(toHdlDate(parseDate('29/02/2024', 'DD/MM/YYYY')), '2024/02/29');
    assert.equal(toHdlDate(parseDate('05-Mar-21', 'DD-Mon-YYYY')), '2021/03/05');
    assert.equal(toHdlDate(parseDate('20200101', 'YYYYMMDD')), '2020/01/01');
    assert.equal(toHdlDate(parseDate('43831', 'EXCEL_SERIAL')), '2020/01/01');
    assert.equal(hdlEscape('Ana|Maria'), 'Ana\\|Maria');
    const c = new Catalog();
    assert.equal(c.lookupCode('SEX', 'female'), 'F'); assert.equal(c.lookupCode('SEX', 'Unknown'), null);
    assert.equal(c.withPodLookups({ SEX: ['M', 'F', 'X'] }).lookupCode('SEX', 'x'), 'X');
  });

  it('applies fixes to a copy and never changes the original table', () => {
    const t = { columns: ['ID', 'S'], rows: [{ ID: '1', S: 'Male' }, { ID: '2', S: ' Female ' }, { ID: '3', S: null }] };
    const r = applyFixes(t, [{ code: 'a', fix: { type: 'exclude_rows', rows: [2] } }, { code: 'b', fix: { type: 'value_map', column: 'S', map: { Male: 'M', Female: 'F' } } },
      { code: 'c', fix: { type: 'add_column', column: 'LegalEmployerName', value: 'Brightline Inc' } }]);
    assert.deepEqual(r.table.rows, [{ ID: '1', S: 'M', LegalEmployerName: 'Brightline Inc' }, { ID: '2', S: 'F', LegalEmployerName: 'Brightline Inc' }]);
    assert.equal(t.rows[0].S, 'Male'); assert.equal(t.columns.length, 2);
    assert.throws(() => applyFixes(t, [{ code: 'x', fix: { type: 'trim', columns: ['NOPE'] } }]), /unknown column/);
    const e = applyFixes(t, [{ code: 'manual', fix: { type: 'cell_edits', edits: [{ row: 0, column: 'PositionCode', value: 'P1' }] } }]);
    assert.deepEqual(e.table.columns, ['ID', 'S', 'PositionCode'], 'an edit may add a column the file lacks');
    assert.equal(e.table.rows[0].PositionCode, 'P1'); assert.equal(e.table.rows[1].PositionCode, null);
    assert.throws(() => applyFixes(t, [{ code: 'm', fix: { type: 'cell_edits', edits: [{ row: 0, column: 'x; y', value: '1' }] } }]), /cannot be a column name/);
  });

  const file = (path, object, columns, data) => {
    const table = { columns, rows: data.map(d => Object.fromEntries(columns.map((c, i) => [c, d[i] ?? null]))), encoding: 'utf-8' };
    return { path, object, table, profiles: profileTable(table).profiles };
  };

  it('a national ID side sheet with no person number says so plainly and offers the workers in the load', () => {
    const w = file('a/workers.csv', 'Worker', ['EMPLID', 'LAST_NM', 'HIRE_DT'], [['E1', 'Li', '2020-01-01'], ['E2', 'Ng', '2020-01-01']]);
    const n = file('a/national_id.csv', 'PersonNationalIdentifier', ['PersonNumber', 'LegislationCode', 'NationalIdentifierType', 'NationalIdentifierNumber'], [[null, 'IN', 'ORA_HRX_IN_PAN', 'X1'], ['E7', 'DE', 'SIN', 'Y2']]);
    const { issues } = validate(new Catalog(), [w, n]);
    const blank = issues.find(i => i.rule_id === 'REQUIRED_BLANK' && i.file_path === 'a/national_id.csv');
    assert.ok(blank, JSON.stringify(issues.map(i => i.rule_id)));
    assert.equal(blank.title, 'Person number is empty in 1 record');
    assert.match(blank.detail, /Oracle needs a person number for every national identifier, and record 1 has nothing in column "PersonNumber"/);
    assert.deepEqual(blank.options, ['E1', 'E2']); assert.equal(blank.options_from, 'load');
    const orphan = issues.find(i => i.rule_id === 'ORPHAN_RECORD' && i.file_path === 'a/national_id.csv');
    assert.match(orphan.title, /1 record belong to a worker that isn't in this load/); assert.deepEqual(orphan.options, ['E1', 'E2']);
    const m = validate(new Catalog(), [file('a/w.csv', 'Worker', ['EMPLID', 'LAST_NM', 'FIRST_NM', 'HIRE_DT'], [['E1', 'Li', 'A', '2020-01-01']])]).issues.find(i => i.needs_value === 'WorkRelationship.LegalEmployerName');
    assert.equal(m.title, 'Legal employer is missing for all 1 record');
    assert.match(m.detail, /Oracle can't load a worker without a legal employer/);
    const c = new Catalog();
    assert.equal(c.lookupCode('WORKER_TYPE', 'Full Time Employee'), 'E', 'a description that names one code');
    assert.equal(c.lookupCode('ASSIGNMENT_ACTION', 'ADD_CWK'), 'ADD_CWK', "Oracle's hire action for contingent workers");
    const le = file('a/w2.csv', 'Worker', ['EMPLID', 'LAST_NM', 'HIRE_DT', 'COMPANY'], [['E1', 'Li', '2020-01-01', 'IGT Solutions Private Limited']]);
    const ni = validate(c, [le], { instanceValues: { legal_employer: ['Surya Hospitals Private Limited', 'IGT Solutions India Pvt Ltd'] } }).issues.find(i => i.rule_id === 'NOT_IN_ORACLE');
    assert.match(ni.recommendation, /IGT Solutions Private Limited → IGT Solutions India Pvt Ltd/, 'the match shares a distinctive word, not "Private Limited"');
  });

  it('validates each file on its own mapping when several files feed one object', () => {
    const w1 = file('a/workers_us.csv', 'Worker', ['EMPLID', 'LAST_NM', 'HIRE_DT'], [['E1', 'Li', '2020-01-01'], ['E2', 'Ng', '2020-01-01']]);
    const w2 = file('b/workers_in.csv', 'Worker', ['PERSON_ID', 'SURNAME', 'START_DATE'], [['E3', 'Rao', '2021-01-01'], ['E3', 'Das', '2021-01-01']]);
    const sal = file('c/sal.csv', 'Salary', ['EMPLID', 'EFFDT', 'ANNUAL_RT', 'CURRENCY'], [['E1', '2020-02-01', '1', 'USD'], ['E3', '2020-06-01', '2', 'USD'], ['E9', '2021-01-01', '3', 'USD']]);
    const { issues } = validate(new Catalog(), [w1, w2, sal]);
    const rule = (r, path) => issues.filter(i => i.rule_id === r && (!path || i.file_path === path));
    assert.equal(rule('DUPLICATE_KEY', 'b/workers_in.csv')[0].affected_rows, 2);
    assert.equal(rule('DUPLICATE_KEY', 'a/workers_us.csv').length, 0);
    assert.equal(rule('ORPHAN_RECORD')[0].affected_rows, 1, 'E1 and E3 come from different worker files; only E9 is unknown');
    assert.equal(rule('DATE_BEFORE_PARENT')[0].affected_rows, 1, 'E3 salary before the hire date in the second file');
    assert.equal(new Set(issues.map(i => i.fingerprint)).size, issues.length);
  });

  it('masks personal values quoted in finding text, not only in samples', () => {
    const w = file('w.csv', 'Worker', ['EMPLID', 'LAST_NM', 'HIRE_DT', 'MGR_ID'], [['E1', 'Li', '2020-01-01', null], ['E2', 'Ng', '2020-01-01', 'Smith, Jane']]);
    w.profiles.find(p => p.name === 'MGR_ID').pii_class = 'name';
    const { issues } = validate(new Catalog(), [w], { mask: (v, cls) => (cls ? '[masked]' : v) });
    const ref = issues.find(i => i.rule_id === 'REFERENCE_MISSING');
    assert.ok(ref, 'missing manager found');
    assert.doesNotMatch(JSON.stringify(issues), /Jane/);
    assert.deepEqual(ref.missing_values, ['[masked]']);
  });

  it('reads US and European numbers and refuses anything else', () => {
    assert.equal(parseNumber('1,234.56'), 1234.56); assert.equal(parseNumber('1.234,56'), 1234.56); assert.equal(parseNumber('1234,5'), 1234.5);
    assert.equal(parseNumber('$ 40,000'), 40000); assert.equal(parseNumber('-12'), -12); assert.equal(parseNumber('1.2.3'), null); assert.equal(parseNumber('12a'), null);
  });

  it('uses the most similar remembered mapping, including for a differently named column', () => {
    const t = file('x.csv', 'Worker', ['EMP_NO', 'SURNAME_TXT', 'JOIN_DATE'], [['1', 'Li', '2020-01-01']]);
    const p = proposeMappings(new Catalog(), 'Worker', t.profiles, [
      { source_field: 'EMP_NO', target_attribute: 'Worker.PersonNumber', similarity: 0.91 },
      { source_field: 'SURNAME_TXT', target_attribute: 'PersonName.FirstName', similarity: 0.92 },
      { source_field: 'SURNAME_TXT', target_attribute: 'PersonName.LastName', similarity: 0.98, approved_count: 4 },
      { source_field: 'JOIN_DATE', target_attribute: 'Worker.StartDate', similarity: 0.5 }]);
    const by = Object.fromEntries(p.mappings.filter(m => !m.source_field.startsWith('(')).map(m => [m.source_field, m]));
    assert.equal(by.SURNAME_TXT.target_attribute, 'PersonName.LastName'); assert.equal(by.SURNAME_TXT.origin, 'recalled');
    assert.equal(by.EMP_NO.target_attribute, 'Worker.PersonNumber');
    assert.notEqual(by.JOIN_DATE?.origin, 'recalled', 'weak memories are ignored');
  });

  it('writes one file to two objects, keeps assignment numbers consistent, and masks rejected values', () => {
    const c = new Catalog();
    const w = file('w.csv', 'Worker', ['EMPLID', 'LAST_NM', 'HIRE_DT', 'ASG_NO', 'BIRTHDATE'], [['P1', 'Li', '2020-01-01', 'A-77', '1990-01-01'], ['P2', 'Ng', '2020-01-01', 'A-78', '1990-02-30']]);
    const both = file('pay.csv', 'Salary', ['EMPLID', 'EFFDT', 'AMT', 'PCT'], [['P1', '2020-01-01', '1.000,50', '100']]);
    const rows = [];
    const add = (path, object, ms) => rows.push(...ms.map(([f, t, spec]) => ({ source_path: path, object_name: object, source_field: f, target_attribute: t, transform_spec: spec })));
    const trim = { type: 'trim' }, iso = { type: 'date', from: 'YYYY-MM-DD' };
    add('w.csv', 'Worker', [['EMPLID', 'Worker.PersonNumber', trim], ['LAST_NM', 'PersonName.LastName', trim], ['HIRE_DT', 'Worker.StartDate', iso], ['ASG_NO', 'Assignment.AssignmentNumber', trim],
      ['BIRTHDATE', 'Worker.DateOfBirth', iso], ['(constant)', 'PersonName.LegislationCode', { type: 'constant', value: 'US' }], ['(constant)', 'WorkRelationship.LegalEmployerName', { type: 'constant', value: 'X Inc' }],
      ['(constant)', 'WorkRelationship.WorkerType', { type: 'constant', value: 'E' }], ['(constant)', 'Assignment.BusinessUnitShortCode', { type: 'constant', value: 'BU' }]]);
    add('pay.csv', 'Salary', [['EMPLID', 'Salary.AssignmentNumber', trim], ['EFFDT', 'Salary.DateFrom', iso], ['AMT', 'Salary.SalaryAmount', { type: 'number' }], ['(constant)', 'Salary.SalaryBasisName', { type: 'constant', value: 'Annual' }]]);
    add('pay.csv', 'PersonalPaymentMethod', [['EMPLID', 'PersonalPaymentMethod.AssignmentNumber', trim], ['PCT', 'PersonalPaymentMethod.Percentage', { type: 'number' }],
      ['(constant)', 'PersonalPaymentMethod.OrganizationPaymentMethodCode', { type: 'constant', value: 'DD' }]]);
    assert.deepEqual(checkMappings(c, [{ ...rows[0], transform_spec: { type: 'derive', fn: 'nope:x' } }]), ['w.csv Worker EMPLID: unknown derivation nope:x']);
    const masked = (v, path, col) => (col === 'BIRTHDATE' ? '****' : v);
    const r = writeHdl(c, [{ ...w, table: w.table }, { path: 'pay.csv', object: 'Salary', table: both.table }, { path: 'pay.csv', object: 'PersonalPaymentMethod', table: both.table }], rows, { mask: masked });
    assert.equal(r.results.Worker.written, 1);
    assert.match(r.results.Worker.rejected[0].reason, /BIRTHDATE "\*\*\*\*" is not a YYYY-MM-DD date/); assert.doesNotMatch(JSON.stringify(r), /1990-02-30/);
    const sal = r.dat.find(d => d.object === 'Salary').text, ppm = r.dat.find(d => d.object === 'PersonalPaymentMethod').text;
    assert.match(sal, /\|A-77\|Annual\|2020\/01\/01\|1000.5$/m, 'salary uses the mapped assignment number and the European amount');
    assert.match(ppm, /MERGE\|PersonalPaymentMethod\|HRC_SQLLOADER\|P1_PPM_1\|A-77\|PPM1\|/, 'payment key has no row number');
  });

  it('reads working hours written with their frequency, and checks reference values against the instance', () => {
    const c = new Catalog();
    const pos = file('pos.csv', 'Position', ['PositionCode', 'Name', 'BusinessUnitName', 'JobCode', 'LocationCode', 'LocationSetCode', 'EffectiveStartDate', 'Standard working hours'], [
      ['P1', 'Analyst', 'IGT India', 'J1', '2001', 'IGT_IND_RDS', '2026-04-01', '45 W'], ['P2', 'Lead', 'IGT India', 'J1', 'PUNE', 'COMMON', '2026-04-01', '37.5 hours per week']]);
    const iv = { business_unit: ['IGT India'], job: ['J1'], location: ['PUNE', 'PUNE01'], set: ['COMMON', 'IGT_IND'] };
    const v = validate(c, [pos], { instanceValues: iv });
    assert.ok(!v.issues.some(i => i.rule_id === 'NUMBER_FORMAT'), '45 W is a number of hours a week');
    const hrs = proposeMappings(c, 'Position', pos.profiles).mappings.find(m => m.source_field === 'Standard working hours');
    assert.equal(hrs.target_attribute, 'Position.StandardWorkingHours', 'hours with a unit go to the hours, not the frequency');
    assert.equal(c.lookupCode('TIME_UNIT', '45 W'), null, 'a fix never turns 45 W into W');
    const loc = v.issues.find(i => i.rule_id === 'NOT_IN_ORACLE' && i.column === 'LocationCode');
    assert.ok(loc, 'location 2001 is not in the instance'); assert.deepEqual(loc.records, [1]); assert.equal(loc.attribute, 'Position.LocationCode');
    const set = v.issues.find(i => i.rule_id === 'NOT_IN_ORACLE' && i.column === 'LocationSetCode');
    assert.ok(set); assert.equal(set.closest.IGT_IND_RDS, 'IGT_IND', 'the closest set is offered');
    assert.ok(!v.issues.some(i => i.rule_id === 'NOT_IN_ORACLE' && /BusinessUnit|JobCode/.test(i.column)), 'values the instance has pass');
    assert.ok(!v.issues.some(i => i.rule_id === 'REFERENCE_UNVERIFIED' && i.column === 'JobCode'), 'checked on the pod, so not left unverified');
    const rows = [['PositionCode', 'Position.PositionCode'], ['Name', 'Position.Name'], ['(constant)', 'Position.DepartmentName', { type: 'constant', value: 'HR' }], ['BusinessUnitName', 'Position.BusinessUnitName'], ['JobCode', 'Position.JobCode'],
      ['EffectiveStartDate', 'Position.EffectiveStartDate', { type: 'date', from: 'YYYY-MM-DD' }], ['Standard working hours', 'Position.StandardWorkingHours', { type: 'number' }]]
      .map(([f, t, spec]) => ({ source_path: 'pos.csv', object_name: 'Position', source_field: f, target_attribute: t, transform_spec: spec || { type: 'trim' } }));
    const r = writeHdl(c, [pos], rows);
    assert.equal(r.results.Position.written, 2, JSON.stringify(r.results.Position.rejected));
    const dat = r.dat.find(d => d.objects.includes('Position')).text.split('\n');
    const head = dat.find(l => l.startsWith('METADATA|Position|')).split('|'), p1 = dat.find(l => l.startsWith('MERGE|Position|') && l.includes('|P1|')).split('|');
    assert.equal(p1[head.indexOf('StandardWorkingHours')], '45'); assert.equal(p1[head.indexOf('StandardWorkingFrequency')], 'W');
  });

  it('reads "not in the list of values" as a wrong code, offers the codes with the right one chosen, and catches it before loading', async () => {
    const { planResolution, finishResolution } = await import('@datawiz/hdl');
    const c = new Catalog(), msg = "The 1 APPROVED value for the HiringStatus attribute is invalid and doesn't exist in the list of values.";
    const values = { 'Position.PositionCode': 'SK_1', 'Position.HiringStatus': '1 APPROVED' };
    const plan = planResolution(c, [{ object: 'Position', key: 'SK_1', message: msg }, { object: 'Position', key: 'SK_2', message: msg }],
      { Position: { SK_1: [{ path: 'p.csv', record: 1, values }], SK_2: [{ path: 'p.csv', record: 2, values: { ...values, 'Position.PositionCode': 'SK_2' } }] } });
    assert.equal(plan.proposals.length, 1, JSON.stringify(plan));
    const pr = plan.proposals[0];
    assert.equal(pr.strategy, 'code'); assert.equal(pr.attribute, 'Position.HiringStatus'); assert.equal(pr.rule, 'lookup_code');
    assert.equal(pr.suggestion, 'APPROVED'); assert.deepEqual(pr.options, ['APPROVED', 'PROPOSED', 'FROZEN']); assert.deepEqual(pr.keys, ['SK_1', 'SK_2']);
    assert.match(pr.explanation, /doesn't accept "1 APPROVED" for hiring status.*APPROVED \(Approved\).*suggests APPROVED/);
    await finishResolution(plan, async () => ({ items: [] }));
    assert.equal(plan.proposals[0].suggestion, 'APPROVED');
    // Before loading: the mapping reads the column as a code, so "1 APPROVED" is written as APPROVED.
    const pos = file('pos.csv', 'Position', ['PositionCode', 'Name', 'HiringStatus', 'PositionType'], [['SK_1', 'Analyst', '1 APPROVED', 'SINGLE'], ['SK_2', 'Lead', 'Approved', 'Shared']]);
    const v = validate(c, [pos]);
    const hs = v.issues.find(i => i.rule_id === 'LOOKUP_VALUE' && i.column === 'HiringStatus');
    assert.ok(hs?.auto_fixable, 'caught before loading, with a fix to apply'); assert.match(hs.recommendation, /1 APPROVED → APPROVED/); assert.match(hs.title, /needs Oracle's code, not the description/);
    const fixed = applyFixes(pos.table, [hs, v.issues.find(i => i.rule_id === 'LOOKUP_VALUE' && i.column === 'PositionType')].map(i => ({ code: i.code, fix: i.fix })));
    assert.deepEqual(fixed.table.rows.map(r => [r.HiringStatus, r.PositionType]), [['APPROVED', 'SINGLE'], ['APPROVED', 'SHARED']]);
    const maps = proposeMappings(c, 'Position', pos.profiles).mappings.filter(m => /HiringStatus|PositionType/.test(m.target_attribute));
    assert.deepEqual(maps.map(m => m.transform_spec?.type), ['lookup', 'lookup']);
  });

  it('checks a location is in the set the records name, and a Common replacement changes the set too', async () => {
    const { planResolution, finishResolution } = await import('@datawiz/hdl');
    const c = new Catalog();
    const pos = file('pos.csv', 'Position', ['PositionCode', 'Name', 'LocationCode', 'LocationSetCode'], [['P1', 'A', 'ABC_MUM', 'ABC IN SET'], ['P2', 'B', 'MUM_LOC_001', 'COMMON'], ['P3', 'C', 'PUNE01', 'ABC IN SET']]);
    const v = validate(c, [pos], { instanceValues: { location: ['ABC_MUM', 'MUM_LOC_001', 'PUNE01'], set: ['ABC IN SET', 'ABC_LOC_SET', 'COMMON'] },
      instanceSets: { location: { ABC_MUM: ['ABC_LOC_SET'], MUM_LOC_001: ['COMMON'], PUNE01: ['ABC IN SET'] } } });
    const w = v.issues.find(i => i.rule_id === 'WRONG_SET');
    assert.ok(w, JSON.stringify(v.issues.map(i => i.rule_id))); assert.deepEqual(w.records, [1], 'only the location from another set');
    assert.match(w.detail, /ABC_MUM is in set ABC_LOC_SET in Oracle, but the records say LocationSetCode ABC IN SET/);
    assert.deepEqual(w.usable.sort(), ['MUM_LOC_001', 'PUNE01'], 'only locations these records can use are offered');
    // After a load: Oracle refuses the location; the Common replacement sets LocationSetCode to COMMON with it.
    const msg = 'You need to enter a valid value for the LocationId attribute. The current values are ABC_MUM.';
    const plan = planResolution(c, [{ object: 'Position', key: 'P1', message: msg }], { Position: { P1: [{ path: 'pos.csv', record: 1, values: { 'Position.LocationCode': 'ABC_MUM', 'Position.LocationSetCode': 'ABC IN SET' } }] } });
    await finishResolution(plan, async (kind, value, opts = {}) => ({ items: value === 'ABC_MUM' ? [{ LocationCode: 'ABC_MUM', SetCode: 'ABC_LOC_SET' }] : opts.set === 'COMMON' ? [{ LocationCode: 'MUM_LOC_001', SetCode: 'COMMON' }] : [] }));
    const pr = plan.proposals.find(x => x.attribute === 'Position.LocationCode');
    assert.deepEqual(pr.options, ['MUM_LOC_001']); assert.equal(pr.paired.attribute, 'Position.LocationSetCode'); assert.equal(pr.paired.by_option.MUM_LOC_001, 'COMMON');
  });

  it('a location that starts after the record is caught before loading, and the correction offers one that exists on the date', async () => {
    const { planResolution, finishResolution } = await import('@datawiz/hdl');
    const c = new Catalog();
    const pos = file('pos.csv', 'Position', ['PositionCode', 'Name', 'EffectiveStartDate', 'LocationCode'], [['P1', 'A', '2026-04-01', 'MUM_LOC_001'], ['P2', 'B', '2026-09-01', 'MUM_LOC_001']]);
    const v = validate(c, [pos], { instanceValues: { location: ['MUM_LOC_001', 'TEST_LOCATION_001'] }, instanceDates: { location: { MUM_LOC_001: ['2026-08-17', '4712-12-31'], TEST_LOCATION_001: ['1951-01-01', '4712-12-31'] } } });
    const w = v.issues.find(i => i.rule_id === 'NOT_ACTIVE_ON_DATE');
    assert.ok(w, JSON.stringify(v.issues.map(i => i.rule_id))); assert.deepEqual(w.records, [1], 'only the record that starts before the location');
    assert.match(w.detail, /MUM_LOC_001 starts in Oracle on 2026-08-17, but these records start on 2026-04-01/);
    assert.deepEqual(w.usable, ['TEST_LOCATION_001']);
    const msg = 'You need to enter a valid value for the LocationId attribute. The current values are 0,MUM_LOC_001.';
    const plan = planResolution(c, [{ object: 'Position', key: 'P1', message: msg }], { Position: { P1: [{ path: 'pos.csv', record: 1, values: { 'Position.LocationCode': 'MUM_LOC_001', 'Position.EffectiveStartDate': '2026/04/01' } }] } });
    const items = [{ LocationCode: 'MUM_LOC_001', LocationName: 'Mumbai Bandra Kurla Complex Office', SetCode: 'COMMON', ActiveStatus: 'A', EffectiveStartDate: '2026-08-17', EffectiveEndDate: '4712-12-31' },
      { LocationCode: 'TEST_LOCATION_001', LocationName: 'Mumbai Office', SetCode: 'COMMON', ActiveStatus: 'A', EffectiveStartDate: '1951-01-01', EffectiveEndDate: '4712-12-31' },
      { LocationCode: 'ABC_MUM', LocationName: 'ABC Mumbai Head Office', SetCode: 'ABC_LOC_SET', ActiveStatus: 'I', EffectiveStartDate: '2005-04-01' }];
    await finishResolution(plan, async (kind, value) => ({ items: value ? items.filter(x => x.LocationCode === value) : items }));
    const pr = plan.proposals.find(x => x.attribute === 'Position.LocationCode');
    assert.deepEqual(pr.options, ['TEST_LOCATION_001'], 'only locations that exist on 2026-04-01 and are active');
    assert.match(pr.explanation, /only starts in Oracle on 2026-08-17, but these records start on 2026-04-01/);
    assert.equal(pr.suggestion, 'TEST_LOCATION_001');
  });

  it('a branch or account naming its bank with another country is caught before loading', () => {
    const c = new Catalog();
    const bank = file('bank.csv', 'Bank', ['BankName', 'CountryCode'], [['Test Bank', 'SA']]);
    const br = file('branch.csv', 'BankBranch', ['BankName', 'CountryCode', 'BankBranchName'], [['Test Bank', 'ZA', 'Main'], ['Other Bank', 'ZA', 'X']]);
    const acct = file('acct.csv', 'ExternalBankAccount', ['PersonNumber', 'BankName', 'CountryCode', 'BankBranchName', 'AccountNumber'], [['1', 'Test Bank', 'SA', 'Main', '123']]);
    const v = validate(c, [bank, br, acct], {});
    const m = v.issues.filter(i => i.rule_id === 'PARENT_MISMATCH');
    const onBranch = m.find(i => i.object_name === 'BankBranch' && i.related_object === 'Bank');
    assert.ok(onBranch, JSON.stringify(v.issues.map(i => [i.object_name, i.rule_id])));
    assert.deepEqual(onBranch.records, [1], 'a bank not in the file at all may already be in Oracle');
    assert.match(onBranch.detail, /CountryCode ZA, but your Bank file has it with CountryCode SA/);
    assert.ok(m.find(i => i.object_name === 'ExternalBankAccount' && i.related_object === 'BankBranch'), 'the account names a branch in SA that the branch file has in ZA');
    assert.ok(!m.find(i => i.object_name === 'ExternalBankAccount' && i.related_object === 'Bank'), 'the account matches its bank');
  });

  it('a file Oracle refuses over unknown columns gets one fix: leave them out, which the layout then remembers', async () => {
    const { planResolution, finishResolution } = await import('@datawiz/hdl');
    const c = new Catalog();
    const msgs = ['The file definition for the Bank Branch business object has critical errors. The data for the Bank Branch object should not be loaded until these issues are resolved.',
      'The METADATA line can\'t be processed because the BankBranchType attribute is unknown for V2 version of the BankBranch business object. Use the View Business Objects task to review details of the attributes supported by this object.',
      'The METADATA line can\'t be processed because the BankNumber attribute is unknown for V2 version of the BankBranch business object.'];
    const plan = planResolution(c, msgs.map((m, i) => ({ object: 'BankBranch', key: i ? 'line 1' : 'whole file', message: m })), {});
    await finishResolution(plan, async () => ({ items: [] }));
    assert.equal(plan.proposals.length, 1, JSON.stringify(plan.proposals));
    const p = plan.proposals[0];
    assert.equal(p.strategy, 'drop_field'); assert.deepEqual(p.fields, ['BankBranchType', 'BankNumber']);
    assert.match(p.explanation, /has no column named BankBranchType, BankNumber, so it refused the whole file/);
    assert.ok(!plan.guidance.some(g => g.rule === 'file_definition'), '"stopped the whole file" adds nothing once its cause has a fix');
    const before = c.layouts.BankBranch.components[0].fields, after = c.withoutFields({ BankBranch: ['BankBranchType', 'BankNumber'] }).layouts.BankBranch.components[0].fields;
    assert.ok('BankBranchType' in before && !('BankBranchType' in after) && !('BankNumber' in after) && 'BankName' in after);
    assert.ok('BankBranchType' in c.layouts.BankBranch.components[0].fields, 'the shared catalog is not changed');
  });

  it('writes assignment history, terminations and person details into one Worker.dat', () => {
    const c = new Catalog();
    const job = file('job.csv', 'Worker', ['EMPLID', 'LAST_NM', 'HIRE_DT', 'EFFDT', 'ACTION', 'JOBCODE', 'TERM_DT'], [
      ['P1', 'Li', '2020-01-01', '2021-06-01', 'PRO', 'J2', ''], ['P1', 'Li', '2020-01-01', '2020-01-01', 'HIR', 'J1', ''], ['P1', 'Li', '2020-01-01', '2022-03-15', 'XFR', 'J3', ''],
      ['P2', 'Ng', '2019-05-01', '2019-05-01', 'HIR', 'J1', '2023-01-31'], ['P3', 'Oz', '2021-01-01', '2020-06-01', 'DTA', 'J1', ''], ['P1', 'Li', '2020-01-01', '2021-06-01', 'DTA', 'J9', '']]);
    const addr = file('addr.csv', 'PersonAddress', ['EMPLID', 'ADDRESS1', 'CITY', 'COUNTRY', 'EFFDT'], [['P1', '1 Main St', 'Pune', 'IN', '2020-01-01'], ['P1', '9 New Rd', 'Pune', 'IN', '2022-01-01']]);
    const ee = file('ee.csv', 'ElementEntry', ['EMPLID', 'ERNCD', 'EFFDT', 'AMT'], [['P1', 'Car Allowance', '2021-01-01', '1,200.00']]);
    const abs = file('abs.csv', 'PersonAbsenceEntry', ['EMPLID', 'LEAVETYPE', 'BEGIN_DT', 'END_DT'], [['P2', 'Vacation', '2022-07-04', '2022-07-08']]);
    const rows = [], trim = { type: 'trim' }, iso = { type: 'date', from: 'YYYY-MM-DD' }, k = v => ({ type: 'constant', value: v });
    const add = (path, object, ms) => rows.push(...ms.map(([f, t, spec]) => ({ source_path: path, object_name: object, source_field: f, target_attribute: t, transform_spec: spec })));
    add('job.csv', 'Worker', [['EMPLID', 'Worker.PersonNumber', trim], ['LAST_NM', 'PersonName.LastName', trim], ['HIRE_DT', 'Worker.StartDate', iso],
      ['EFFDT', 'Assignment.EffectiveStartDate', iso], ['ACTION', 'Assignment.ActionCode', { type: 'lookup', lookup: 'ASSIGNMENT_ACTION' }], ['JOBCODE', 'Assignment.JobCode', trim],
      ['TERM_DT', 'WorkRelationship.ActualTerminationDate', iso], ['(constant)', 'PersonName.LegislationCode', k('IN')], ['(constant)', 'WorkRelationship.LegalEmployerName', k('X Ltd')],
      ['(constant)', 'WorkRelationship.WorkerType', k('E')], ['(constant)', 'Assignment.BusinessUnitShortCode', k('BU')],
      ['(derived)', 'Assignment.AssignmentNumber', { type: 'derive', fn: 'assignment_number:Worker.PersonNumber' }]]);
    add('addr.csv', 'PersonAddress', [['EMPLID', 'PersonAddress.PersonNumber', trim], ['ADDRESS1', 'PersonAddress.AddressLine1', trim], ['CITY', 'PersonAddress.TownOrCity', trim],
      ['COUNTRY', 'PersonAddress.Country', { type: 'lookup', lookup: 'COUNTRY' }], ['EFFDT', 'PersonAddress.EffectiveStartDate', iso], ['(constant)', 'PersonAddress.AddressType', k('HOME')]]);
    add('ee.csv', 'ElementEntry', [['EMPLID', 'ElementEntry.AssignmentNumber', trim], ['ERNCD', 'ElementEntry.ElementName', trim], ['EFFDT', 'ElementEntry.EffectiveStartDate', iso],
      ['AMT', 'ElementEntry.ScreenEntryValue', { type: 'number' }], ['(constant)', 'ElementEntry.LegislativeDataGroupName', k('IN LDG')], ['(constant)', 'ElementEntry.InputValueName', k('Amount')],
      ['(constant)', 'ElementEntry.EntryType', k('E')]]);
    add('abs.csv', 'PersonAbsenceEntry', [['EMPLID', 'PersonAbsenceEntry.PersonNumber', trim], ['LEAVETYPE', 'PersonAbsenceEntry.AbsenceType', trim], ['BEGIN_DT', 'PersonAbsenceEntry.StartDate', iso],
      ['END_DT', 'PersonAbsenceEntry.EndDate', iso], ['(constant)', 'PersonAbsenceEntry.Employer', k('X Ltd')], ['(constant)', 'PersonAbsenceEntry.AbsenceStatus', k('SUBMITTED')],
      ['(constant)', 'PersonAbsenceEntry.ApprovalStatus', k('APPROVED')]]);
    assert.deepEqual(checkMappings(c, rows), []);
    const r = writeHdl(c, [job, addr, ee, abs], rows);
    const wk = r.dat.find(d => d.file_name === 'Worker.dat');
    assert.deepEqual(wk.objects, ['Worker', 'PersonAddress'], 'addresses share Worker.dat');
    assert.equal(r.dat.filter(d => d.file_name === 'Worker.dat').length, 1);
    const asg = wk.text.split('\n').filter(l => l.startsWith('MERGE|Assignment|') && l.includes('|P1_ASG|'));
    assert.equal(asg.length, 3, 'one assignment row per change date for P1');
    const head = wk.text.split('\n').find(l => l.startsWith('METADATA|Assignment|')).split('|');
    const col = n => head.indexOf(n);
    const f = asg.map(l => l.split('|'));
    assert.deepEqual(f.map(x => [x[col('EffectiveStartDate')], x[col('EffectiveEndDate')], x[col('ActionCode')], x[col('JobCode')]]), [
      ['2020/01/01', '2021/05/31', 'HIRE', 'J1'], ['2021/06/01', '2022/03/14', 'PROMOTION', 'J2'], ['2022/03/15', '', 'TRANSFER', 'J3']]);
    assert.equal(wk.text.split('\n').filter(l => l.startsWith('MERGE|Worker|') && l.includes('|P1|')).length, 1, 'the person is written once');
    assert.equal(wk.text.split('\n').filter(l => l.startsWith('MERGE|WorkTerms|') && l.includes('|P1_WT|')).length, 3, 'work terms follow the assignment');
    const rej = r.results.Worker.rejected.map(x => x.reason).join(' / ');
    assert.match(rej, /appears earlier in the load/, 'two changes on one date are refused');
    assert.match(rej, /before the start date/, 'a change before the hire date is refused');
    const wrHead = wk.text.split('\n').find(l => l.startsWith('METADATA|WorkRelationship|')).split('|');
    const p2 = wk.text.split('\n').find(l => l.startsWith('MERGE|WorkRelationship|') && l.includes('P2_WR')).split('|');
    assert.equal(p2[wrHead.indexOf('ActualTerminationDate')], '2023/01/31'); assert.equal(p2[wrHead.indexOf('TerminateWorkRelationshipFlag')], 'Y');
    const ad = wk.text.split('\n').filter(l => l.startsWith('MERGE|PersonAddress|'));
    assert.equal(ad.length, 2); assert.match(ad[0], /\|P1_ADDR_HOME\|P1\|2020\/01\/01\|2021\/12\/31\|HOME\|1 Main St\|/); assert.match(ad[1], /\|Y$/);
    assert.match(r.dat.find(d => d.file_name === 'ElementEntry.dat').text, /MERGE\|ElementEntryValue\|.*\|Amount\|1200$/m);
    assert.match(r.dat.find(d => d.file_name === 'PersonAbsenceEntry.dat').text, /MERGE\|PersonAbsenceEntry\|HRC_SQLLOADER\|P2_ABS_Vacation_20220704\|P2\|X Ltd\|Vacation\|\|2022\/07\/04\|2022\/07\/08\|\|\|\|\|SUBMITTED\|APPROVED\|$/m);
  });

  it('proposes corrections for refused records from the values Oracle holds', async () => {
    const { planResolution, finishResolution } = await import('@datawiz/hdl');
    const c = new Catalog(), msg = 'You need to enter a valid value for the LocationSetId attribute. The current values are IGT_IND_RDS.';
    const rec = (loc) => [{ path: 'p.csv', record: 1, values: { 'Position.LocationCode': loc, 'Position.LocationSetCode': 'IGT_IND_RDS' } }];
    const plan = planResolution(c, [{ object: 'Position', key: 'A', message: msg }, { object: 'Position', key: 'B', message: msg }, { object: 'Position', key: 'C', message: 'Something new.' }],
      { Position: { A: rec('PUNE01'), B: rec('2001'), C: rec('PUNE01') } });
    const pod = { location: [{ LocationCode: 'PUNE01', SetCode: 'COMMON' }, { LocationCode: 'MUM2001', SetCode: 'MHEL' }], set: [{ SetCode: 'COMMON' }, { SetCode: 'MHEL' }] };
    await finishResolution(plan, async (kind, value) => ({ items: (pod[kind] || []).filter(x => value == null || Object.values(x)[0] === value) }));
    const [a, b] = plan.proposals;
    assert.deepEqual([a.attribute, a.keys, a.suggestion], ['Position.LocationSetCode', ['A'], 'COMMON'], 'the set of the location Oracle holds');
    assert.deepEqual([b.attribute, b.strategy, b.options], ['Position.LocationCode', 'choose_related', ['PUNE01', 'MUM2001']], 'a missing location: choose one Oracle has');
    assert.equal(b.paired.by_option.MUM2001, 'MHEL'); assert.match(b.explanation, /2001 is not in Oracle.*Set IGT_IND_RDS does not exist/);
    assert.deepEqual(plan.unmatched.map(u => u.key), ['C']);
  });

  it('reads the "value of the attribute ... isn\'t valid" message, offers Common-set values, and checks every reference in a refused record', async () => {
    const { planResolution, finishResolution, parseMessage } = await import('@datawiz/hdl');
    assert.deepEqual(parseMessage("The value of the attribute department ID isn't valid."), { attribute: 'DepartmentId', value: null });
    const c = new Catalog();
    const values = { 'Position.DepartmentName': '30003-Human Resources', 'Position.JobCode': 'JOB-404', 'Position.LocationCode': 'LOC-2', 'Position.BusinessUnitName': 'ABC Audit' };
    const plan = planResolution(c, [{ object: 'Position', key: 'K1', message: "The value of the attribute department ID isn't valid." }], { Position: { K1: [{ path: 'p.csv', record: 1, values }] } });
    const pod = { department: [{ Name: '30003-Human Resources', SetCode: 'MHEL', SetName: 'MANIPAL' }, { Name: 'DEL_Human Resources', SetCode: 'COMMON' }, { Name: 'Finance', SetCode: 'COMMON' }],
      location: [{ LocationCode: 'LOC-2', SetCode: 'COMMON' }], job: [{ JobCode: 'JOB-001' }], business_unit: [{ Name: 'ABC Audit' }] };
    const key = { department: 'Name', location: 'LocationCode', job: 'JobCode', business_unit: 'Name' };
    await finishResolution(plan, async (kind, value, opts = {}) => ({ items: (pod[kind] || []).filter(x => (value == null || x[key[kind]] === value) && (!opts.set || x.SetCode === opts.set)) }));
    const dept = plan.proposals.find(p => p.attribute === 'Position.DepartmentName'), job = plan.proposals.find(p => p.attribute === 'Position.JobCode');
    assert.deepEqual([dept.options, dept.suggestion], [['DEL_Human Resources', 'Finance'], 'DEL_Human Resources']);
    assert.match(dept.explanation, /in set MHEL \(MANIPAL\), which these records cannot use/);
    assert.ok(job, 'a missing job is caught before the next load'); assert.match(job.message, /JOB-404 is not in Oracle/); assert.deepEqual(job.options, ['JOB-001']);
    assert.ok(!plan.proposals.some(p => p.attribute === 'Position.LocationCode' || p.attribute === 'Position.BusinessUnitName'), 'values Oracle has are not raised');
  });

  it('knows Oracle HDL errors: what each means, and fixes the ones Oracle data can settle', async () => {
    const { classify, planResolution, finishResolution } = await import('@datawiz/hdl');
    const cases = {
      'You need to enter a valid value for the JobId attribute. The current values are ENGG.': ['invalid_reference', 'JobId'],
      "The value of the attribute department ID isn't valid.": ['invalid_reference', 'DepartmentId'],
      "The value MUM9 for the LocationId attribute isn't active as of the effective start date.": ['inactive_on_date', 'LocationId'],
      'You must provide a value for the LegislationCode attribute.': ['required_missing', 'LegislationCode'],
      'ORA-01400: cannot insert NULL into ("HR"."PER_PERSON_NAMES_F"."LAST_NAME")': ['required_missing', 'LastName'],
      'ORA-12899: value too large for column "HR"."PER_JOBS_F"."JOB_CODE" (actual: 40, maximum: 30)': ['too_long', 'JobCode'],
      "The value XX isn't a valid code for the lookup type SEX.": ['lookup_code', null],
      'The person number 1001 already exists.': ['already_exists', null],
      "The salary records weren't processed because of errors in the parent record.": ['cascade', null],
      "The source system owner LEGACY isn't valid.": ['source_owner', null],
      'Future-dated changes exist for this assignment.': ['future_dated', null],
      "You don't have the privilege to load this business object.": ['access', null],
      'ORA-06502: PL/SQL: numeric or value error': ['technical', null],
      'Something nobody has seen.': [null, null] };
    for (const [m, [rule, attr]] of Object.entries(cases)) {
      const c = classify(m);
      assert.equal(c?.rule ?? null, rule, m); if (attr) assert.equal(c.attribute, attr, m);
    }
    const c = new Catalog(), rec = v => [{ path: 'p.csv', record: 1, values: v }];
    const recs = { Position: { A: rec({ 'Position.LocationCode': 'MUM9', 'Position.EffectiveStartDate': '2020/01/01', 'Position.Name': 'A very long position name here' }),
      B: rec({ 'Position.LocationCode': 'LOC-2', 'Position.EffectiveStartDate': '2024/01/01' }) } };
    const plan = planResolution(c, [
      { object: 'Position', key: 'A', message: "The value MUM9 for the LocationId attribute isn't active as of the effective start date." },
      { object: 'Position', key: 'A', message: "The records weren't processed because of errors in the parent record." },
      { object: 'Position', key: 'B', message: 'ORA-12899: value too large for column "HR"."HR_ALL_POSITIONS_F"."NAME" (actual: 300, maximum: 240)' },
      { object: 'Position', key: 'B', message: 'The position code SK_2 already exists.' }], recs);
    await finishResolution(plan, async (kind, value) => ({ items: kind === 'location' && value === 'MUM9' ? [{ LocationCode: 'MUM9', SetCode: 'COMMON', EffectiveStartDate: '2022-06-01' }]
      : kind === 'location' && value === 'LOC-2' ? [{ LocationCode: 'LOC-2' }] : [] }));
    const date = plan.proposals.find(p => p.strategy === 'date_ref');
    assert.deepEqual([date.attribute, date.current, date.suggestion], ['Position.EffectiveStartDate', '2020/01/01', '2022/06/01']);
    assert.match(date.explanation, /MUM9 starts in Oracle on 2022\/06\/01/);
    assert.ok(plan.proposals.some(p => p.strategy === 'enter' && p.attribute === 'Position.Name'), 'too long: enter a shorter value');
    assert.deepEqual(plan.guidance.map(g => g.rule), ['already_exists'], 'the parent-error line adds nothing when the record has its own error');
    assert.equal(plan.guidance[0].steps.length, 3);
  });

  it('fills the blanks Oracle leaves in its messages from the record, and explains plan enrollment', async () => {
    const { planResolution, finishResolution } = await import('@datawiz/hdl');
    const { maskMessage } = await import('../../oracle-hcm-mcp/src/client.js');
    const raw = "The accrual process couldn't complete because {1} isn't enrolled in the {2} plan on the effective date of {0}.";
    assert.equal(maskMessage(raw), raw, 'apostrophes are not quotations');
    assert.equal(maskMessage("Person number 'E1001' isn't valid."), 'Person number "…" isn\'t valid.');
    const vals = { 'PersonAccrualDetail.PersonNumber': '1234', 'PersonAccrualDetail.PlanName': 'Earned Leave', 'PersonAccrualDetail.ProcDate': '2024/01/01', 'PersonAccrualDetail.Value': '12' };
    const plan = planResolution(new Catalog(), [{ object: 'PersonAccrualDetail', key: 'K', message: raw }], { PersonAccrualDetail: { K: [{ path: 'a.csv', record: 1, values: vals }] } });
    await finishResolution(plan, async () => ({ items: [] }));
    const g = plan.guidance[0];
    assert.equal(g.rule, 'not_enrolled');
    assert.equal(g.example, "The accrual process couldn't complete because 1234 isn't enrolled in the Earned Leave plan on the effective date of 2024/01/01.");
    assert.equal(g.records[0].detail, 'PersonNumber 1234 · PlanName Earned Leave · ProcDate 2024/01/01');
    assert.ok(g.steps.some(x => /Evaluate Absence Plan Participation/.test(x)));
  });

  describe('pre-verification of the sample legacy folder', () => {
    let root, tools, v;
    before(async () => {
      root = mkdtempSync(join(tmpdir(), 'dw-hdl-'));
      await buildLegacyFolder(join(root, tenant, 'legacy'));
      tools = createFileTools(new Sandbox(tenant, root));
      v = await callFileTool(tools, 'validate_files', { files: FILES });
    });
    const byRule = (rule, obj) => v.issues.filter(i => i.rule_id === rule && (!obj || i.object_name === obj));

    it('finds every seeded defect with a recommendation', () => {
      assert.equal(byRule('DUPLICATE_KEY', 'Worker')[0].affected_rows, 6);
      const ref = byRule('REFERENCE_MISSING', 'Worker')[0];
      assert.equal(ref.affected_rows, 11); assert.deepEqual(ref.missing_values.sort(), ['J-998', 'J-999']);
      assert.equal(byRule('REQUIRED_BLANK', 'Worker')[0].affected_rows, 3);
      const sex = byRule('LOOKUP_VALUE', 'Worker')[0];
      assert.ok(sex.auto_fixable); assert.deepEqual(sex.unknown_values, ['Unknown']); assert.match(sex.recommendation, /Male → M/);
      assert.equal(byRule('EMAIL_FORMAT')[0].affected_rows, 3);
      assert.ok(byRule('DATE_AMBIGUOUS', 'Worker')[0].auto_fixable);
      assert.equal(byRule('ORPHAN_RECORD', 'Salary')[0].affected_rows, 2);
      assert.equal(byRule('REQUIRED_BLANK', 'Salary')[0].fix_type, 'fill_blank');
      assert.equal(byRule('PERCENT_TOTAL')[0].affected_rows, 12 + 3); // 12 people at 70%, plus the 3 duplicated ids' rows
      assert.equal(byRule('ENCODING')[0].object_name, 'PersonalPaymentMethod');
      assert.ok(v.issues.every(i => i.recommendation && /^V-[0-9A-F]{6}$/.test(i.code) && i.fingerprint));
      // ordered by load wave, so reference data is fixed before the people who use it
      const waves = v.issues.map(i => new Catalog().object(i.object_name).wave);
      assert.deepEqual(waves, [...waves].sort((a, b) => a - b));
    });

    it('masks personal values in finding samples', () => {
      const nid = byRule('PII_NONPROD')[0];
      assert.ok(nid.sample.every(s => !/^\d{3}-\d{2}-\d{4}$/.test(String(s.value))));
      const blank = byRule('REQUIRED_BLANK', 'Worker')[0];
      assert.ok(blank.sample.length > 0 && blank.sample.every(s => s.record > 0));
    });

    it('applies the chosen fixes to copies and re-validates', async () => {
      const before = readFileSync(join(root, tenant, 'legacy/employees.csv'), 'utf8');
      const codes = v.issues.filter(i => i.auto_fixable).map(i => i.code);
      const constants = [
        { path: 'legacy/employees.csv', attribute: 'WorkRelationship.LegalEmployerName', value: 'Brightline Logistics Inc' },
        { path: 'legacy/employees.csv', attribute: 'Assignment.BusinessUnitShortCode', value: 'BL-US' },
        { path: 'legacy/comp_history.csv', attribute: 'Salary.SalaryBasisName', value: 'Annual Salary' },
        { path: 'legacy/bank_details.csv', attribute: 'PersonalPaymentMethod.OrganizationPaymentMethodCode', value: 'DIRECT_DEPOSIT' },
        { path: 'legacy/locations.xml', attribute: 'Location.LocationName', value: 'Brightline site' }];
      const blankRow = byRule('REQUIRED_BLANK', 'Worker')[0].sample.map(s => s.record);
      const cell_edits = blankRow.map(record => ({ path: 'legacy/employees.csv', record, column: 'LAST_NM', value: 'Unknown' }));
      const r = await callFileTool(tools, 'apply_fixes', { files: FILES, run_id: RUN, codes, constants, cell_edits });
      assert.equal(readFileSync(join(root, tenant, 'legacy/employees.csv'), 'utf8'), before, 'original unchanged');
      assert.ok(r.outputs.every(o => o.output.startsWith(`work/${RUN}/fixed/`) && existsSync(join(root, tenant, o.output))));
      assert.equal(r.outputs.find(o => o.source.endsWith('comp_history.csv')).rows_out, 342); // 2 orphans and 18 salaries from before the hire date left out
      const left = r.remaining_issues.filter(i => i.severity === 'error').map(i => i.rule_id).sort();
      // REFERENCE_STARTS_LATER shows up once the first round makes the job dates readable; the next round fixes it automatically.
      assert.deepEqual(left, ['COUNTRY_REQUIRED', 'DUPLICATE_KEY', 'DUPLICATE_KEY', 'PERCENT_TOTAL', 'REFERENCE_MISSING', 'REFERENCE_STARTS_LATER'], 'only decisions a person must make remain');
      assert.equal(r.remaining_issues.find(i => i.rule_id === 'DUPLICATE_KEY' && i.object_name === 'Worker').code, byRule('DUPLICATE_KEY', 'Worker')[0].code, 'codes are stable across re-validation');
      const fixed = readFileSync(join(root, tenant, `work/${RUN}/fixed/legacy/employees.csv`), 'utf8');
      assert.match(fixed, /LegalEmployerName/); assert.doesNotMatch(fixed, /\d{3}-\d{2}-\d{4}/); assert.doesNotMatch(fixed, /,Male,/);
    });

    it('proposes mappings, writes HDL from the approved mappings only, and zips it', async () => {
      const fx = await callFileTool(tools, 'apply_fixes', { files: FILES, run_id: RUN, codes: v.issues.filter(i => i.auto_fixable).map(i => i.code), constants: [
        { path: 'legacy/employees.csv', attribute: 'WorkRelationship.LegalEmployerName', value: 'Brightline Logistics Inc' },
        { path: 'legacy/employees.csv', attribute: 'Assignment.BusinessUnitShortCode', value: 'BL-US' },
        { path: 'legacy/comp_history.csv', attribute: 'Salary.SalaryBasisName', value: 'Annual Salary' },
        { path: 'legacy/bank_details.csv', attribute: 'PersonalPaymentMethod.OrganizationPaymentMethodCode', value: 'DIRECT_DEPOSIT' },
        { path: 'legacy/locations.xml', attribute: 'Location.LocationName', value: 'Brightline site' }] });
      const comp = fx.files_for_next_step.find(f => f.object === 'Salary').path;
      const pm = await callFileTool(tools, 'propose_mappings', { files: fx.files_for_next_step,
        memory: { [comp]: [{ source_field: 'REASON', target_attribute: 'Salary.ActionReasonCode', similarity: 0.97, approved_count: 3 }] } });
      assert.ok(pm.every(p => p.missing_required.length === 0), 'every required attribute has a source');
      assert.equal(pm.find(p => p.object_name === 'Salary').mappings.find(m => m.source_field === 'REASON').origin, 'recalled');
      const birth = pm.find(p => p.object_name === 'Worker').mappings.find(m => m.target_attribute === 'Worker.DateOfBirth');
      assert.deepEqual(birth.transform_spec, { type: 'date', from: 'YYYY-MM-DD' }, 'fixed copy has ISO dates');

      const approved = pm.flatMap(p => p.mappings.map(m => ({ ...m, source_path: p.source_path, object_name: p.object_name })));
      let recorded = null;
      const gated = createFileTools(new Sandbox(tenant, root), undefined, undefined, { approvedMappings: async () => approved, recordHdl: async (_, f) => { recorded = f; } });
      // A file saved under a different spelling of its path is still found, because the saved path is used as is.
      await assert.rejects(callFileTool(tools, 'write_hdl', { run_id: RUN }), /needs the database/);
      const refused = createFileTools(new Sandbox(tenant, root), undefined, undefined, { approvedMappings: async () => { throw new Error('the mapping gate is not approved'); } });
      await assert.rejects(callFileTool(refused, 'write_hdl', { run_id: RUN }), /not approved/);

      const w = await callFileTool(gated, 'write_hdl', { run_id: RUN, source_system_owner: 'BRIGHTLINE' });
      assert.equal(w.results.Worker.written, 114); assert.equal(w.results.Worker.rejected_count, 6); // 3 duplicate ids, 3 blank last names
      assert.equal(w.results.Salary.rejected_count, 9); // salaries of the duplicated people
      assert.ok(w.results.Worker.rejected.every(r => r.reason));
      assert.ok(w.notes.every(n => n.count >= 1 && n.note));
      assert.deepEqual(w.files.map(f => f.file_name), ['Location.dat', 'Grade.dat', 'Job.dat', 'Organization.dat', 'Worker.dat', 'Salary.dat', 'PersonalPaymentMethod.dat']);
      assert.equal(recorded.length, 8);
      const worker = readFileSync(join(root, tenant, `work/${RUN}/hdl/Worker.dat`), 'utf8').split('\n');
      assert.ok(worker[0].startsWith('METADATA|Worker|SourceSystemOwner|SourceSystemId|PersonNumber|EffectiveStartDate|StartDate|DateOfBirth'));
      assert.ok(worker.some(l => /^MERGE\|PersonName\|BRIGHTLINE\|E1009_NAME\|E1009\|.*\|Ana\\\|Maria\|/.test(l)), 'pipe inside a value is escaped');
      assert.ok(worker.some(l => l.startsWith('MERGE|PersonLegislativeData|BRIGHTLINE|E1001_LEG|E1001|2010/01/10|US|M|')));
      assert.ok(!worker.some(l => /\d{3}-\d{2}-\d{4}/.test(l)), 'national ids were masked for the test pod');
      // The zip holds the same files, and its checksums are right.
      const z = readFileSync(join(root, tenant, w.zip.path));
      const names = []; let o = 0;
      while (z.readUInt32LE(o) === 0x04034b50) {
        const cs = z.readUInt32LE(o + 18), nl = z.readUInt16LE(o + 26), name = z.toString('utf8', o + 30, o + 30 + nl);
        const data = inflateRawSync(z.subarray(o + 30 + nl, o + 30 + nl + cs));
        assert.equal(data.toString('utf8'), readFileSync(join(root, tenant, `work/${RUN}/hdl/${name}`), 'utf8'));
        names.push(name); o += 30 + nl + cs;
      }
      assert.equal(names.length, 7);
      const again = await callFileTool(gated, 'write_hdl', { run_id: RUN, source_system_owner: 'BRIGHTLINE' });
      assert.equal(again.zip.sha256, w.zip.sha256, 'same input gives the same zip');
    });

    it('refuses codes that are unknown or have no automatic fix, and paths outside the sandbox', async () => {
      const manual = byRule('DUPLICATE_KEY')[0].code;
      await assert.rejects(callFileTool(tools, 'apply_fixes', { files: FILES, run_id: RUN, codes: [manual] }), /no automatic fix/);
      await assert.rejects(callFileTool(tools, 'apply_fixes', { files: FILES, run_id: RUN, codes: ['V-999'] }), /unknown finding codes/);
      await assert.rejects(callFileTool(tools, 'apply_fixes', { files: FILES, run_id: '../x', codes: [] }), /uuid|Invalid/i);
      await assert.rejects(callFileTool(tools, 'validate_files', { files: [{ path: '../other/x.csv', object: 'Worker' }] }), /\.\./);
    });
  });
});
