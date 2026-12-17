import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Sandbox } from '../src/sandbox.js';
import { createFileTools, callFileTool } from '../src/tools.js';
import { buildLegacyFolder, N_EMP } from './fixtures.js';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { readTable, dataSheets, readXlsxDirect } from '../src/readers.js';
import { readFileSync } from 'node:fs';

const root = mkdtempSync(join(tmpdir(), 'dw-files-'));
const tenant = randomUUID();
let tools, result;
const call = (n, a) => callFileTool(tools, n, a);
const file = p => result.files.find(f => f.path === `legacy/${p}`);
const rel = (fp, fc, tp, tc) => result.relationships.find(r => r.from.path === `legacy/${fp}` && r.from.column === fc && r.to.path === `legacy/${tp}` && r.to.column === tc);

describe('files-mcp', () => {
  before(async () => {
    const sb = new Sandbox(tenant, root);
    await buildLegacyFolder(join(sb.root, 'legacy'));
    tools = createFileTools(sb);
    result = await call('analyze_folder', { folder: 'legacy' });
  });

  it('reads workbooks whose XML tags carry a prefix, and prefers a data sheet over sheets already in HDL form', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('HDL view').addRows([['METADATA', 'Position', 'SourceSystemId', 'Name'], ['MERGE', 'Position', 'P1', 'Analyst']]);
    wb.addWorksheet('Source Data').addRows([['PositionId', 'Name', 'Grade code'], ['P1', 'Analyst', 'G1'], ['P2', 'Lead', 'G2']]);
    const z = await JSZip.loadAsync(await wb.xlsx.writeBuffer());
    for (const n of Object.keys(z.files).filter(n => /^xl\/(workbook|worksheets\/sheet\d+)\.xml$/.test(n))) { // what the .NET Open XML SDK writes
      const x = await z.file(n).async('string');
      z.file(n, x.replace(/<(\/?)(?!\?)([A-Za-z])/g, '<$1x:$2').replace('xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"', 'xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'));
    }
    const p = join(root, 'prefixed.xlsx');
    writeFileSync(p, await z.generateAsync({ type: 'nodebuffer' }));
    const t = await readTable(p);
    assert.equal(t.meta.sheet, 'Source Data');
    assert.deepEqual(t.columns, ['PositionId', 'Name', 'Grade code']);
    assert.equal(t.rows.length, 2);
    assert.equal((await readTable(p, { sheet: 'HDL view' })).rows.length, 1, 'a named sheet is still read');
  });

  it('reads workbooks exceljs cannot (inline strings, absolute part paths), and finds each data sheet', async () => {
    const z = new JSZip(), ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const cell = (ref, v) => typeof v === 'number' ? `<c r="${ref}" s="${ref.startsWith('C') ? 1 : 0}"><v>${v}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${v}</t></is></c>`;
    const sheet = rows => `<worksheet xmlns="${ns}"><sheetData>${rows.map((r, i) => `<row r="${i + 1}">${r.map((v, k) => cell(String.fromCharCode(65 + k) + (i + 1), v)).join('')}</row>`).join('')}</sheetData></worksheet>`;
    z.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
    z.file('xl/workbook.xml', `<workbook xmlns="${ns}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Accruals" sheetId="1" r:id="rId1"/><sheet name="Absences" sheetId="2" r:id="rId2"/><sheet name="HDL" sheetId="3" r:id="rId3"/></sheets></workbook>`);
    z.file('xl/_rels/workbook.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + [1, 2, 3].map(n => `<Relationship Id="rId${n}" Type="worksheet" Target="/xl/worksheets/sheet${n}.xml"/>`).join('') + '</Relationships>');
    z.file('xl/styles.xml', `<styleSheet xmlns="${ns}"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`);
    z.file('xl/worksheets/sheet1.xml', sheet([['PersonNumber', 'PlanName', 'ProcDate', 'Value'], ['K1', 'Annual', 45657, 12.5], ['K2', 'Annual', 45657, 8]]));
    z.file('xl/worksheets/sheet2.xml', sheet([['PersonNumber', 'AbsenceType', 'StartDate'], ['K1', 'Sick', 45658]]));
    z.file('xl/worksheets/sheet3.xml', sheet([['METADATA', 'PersonAccrualDetail', 'PersonNumber'], ['MERGE', 'PersonAccrualDetail', 'K1']]));
    const p = join(root, 'tool-made.xlsx');
    writeFileSync(p, await z.generateAsync({ type: 'nodebuffer' }));
    for (const t of [await readTable(p), await readXlsxDirect(readFileSync(p))]) { // whichever reader gets it, the same table
      assert.deepEqual(t.columns, ['PersonNumber', 'PlanName', 'ProcDate', 'Value']);
      assert.deepEqual(t.rows[0], { PersonNumber: 'K1', PlanName: 'Annual', ProcDate: '2024-12-31', Value: '12.5' });
    }
    const t = await readXlsxDirect(readFileSync(p));
    assert.equal(t.meta.reader, 'direct');
    assert.deepEqual(t.rows[0], { PersonNumber: 'K1', PlanName: 'Annual', ProcDate: '2024-12-31', Value: '12.5' }, 'dates come from the cell style');
    assert.deepEqual((await dataSheets(p)).map(x => [x.name, x.rows.length]), [['Accruals', 2], ['Absences', 1]], 'the HDL sheet is left out');
  });

  it('sandbox rejects escapes', async () => {
    const sb = new Sandbox(tenant, root);
    for (const p of ['../x', 'C:/Windows', '/etc/passwd', '\\\\server\\share', 'legacy/../../x']) assert.throws(() => sb.resolve(p), /relative|\.\.|escapes/, p);
    const outside = mkdtempSync(join(tmpdir(), 'dw-outside-')); writeFileSync(join(outside, 'secret.csv'), 'a,b\n1,2');
    symlinkSync(outside, join(sb.root, 'link'), 'junction');
    assert.throws(() => sb.resolve('link/secret.csv'), /escapes/);
    assert.throws(() => new Sandbox('../other', root), /UUID/);
  });

  it('reads every format and skips unsupported files', () => {
    assert.equal(result.files.length, 7);
    assert.deepEqual(result.skipped.map(s => s.path), ['legacy/readme.pdf']);
    const f = Object.fromEntries(result.files.map(x => [x.path.split('/')[1], x]));
    assert.equal(f['employees.csv'].format, 'delimited'); assert.equal(f['employees.csv'].meta.delimiter, ',');
    assert.equal(f['employees.csv'].row_count, N_EMP);
    assert.equal(f['comp_history.csv'].meta.delimiter, ';'); assert.equal(f['comp_history.csv'].row_count, N_EMP * 3 + 2);
    assert.equal(f['grades.txt'].format, 'fixed_width'); assert.equal(f['grades.txt'].col_count, 3); assert.equal(f['grades.txt'].row_count, 4);
    assert.equal(f['job_codes.xlsx'].meta.header_row, 2); assert.equal(f['job_codes.xlsx'].meta.sheet, 'JOBS'); assert.equal(f['job_codes.xlsx'].row_count, 5);
    assert.equal(f['departments.json'].meta.records_at, '$.departments'); assert.equal(f['departments.json'].row_count, 6);
    assert.equal(f['locations.xml'].meta.record_element, 'Location'); assert.equal(f['locations.xml'].row_count, 4);
    assert.match(f['bank_details.csv'].encoding, /latin1/);
  });

  it('profiles columns with HDL-relevant findings', async () => {
    const p = await call('profile_file', { path: 'legacy/employees.csv' });
    const c = Object.fromEntries(p.columns.map(x => [x.name, x]));
    assert.equal(c.EMPLID.key_with_duplicates, true); assert.equal(c.EMPLID.duplicate_values, 3);
    assert.equal(c.BIRTHDATE.inferred_type, 'date:slash'); assert.equal(c.BIRTHDATE.date_format, 'DD/MM/YYYY'); assert.ok(c.BIRTHDATE.date_evidence.ambiguous > 0);
    assert.equal(c.BIRTHDATE.pii_class, 'dob'); assert.equal(c.NATIONAL_ID.pii_class, 'national_id'); assert.equal(c.FIRST_NM.pii_class, 'name');
    assert.deepEqual(c.SEX.top_values.map(v => v.value).sort(), ['Female', 'Male', 'Unknown']);
    assert.equal(c.LAST_NM.null_pct, +(300 / N_EMP).toFixed(2));
    assert.ok(c.EMAIL_ADDR.hints.some(h => /not valid/.test(h)) && c.EMAIL_ADDR.hints.some(h => /spaces/.test(h)));
    assert.ok(c.FIRST_NM.hints.some(h => /HDL delimiter/.test(h)));
    assert.equal(c.HIRE_DT.inferred_type, 'date:YYYY-MM-DD');
    assert.equal(c.NATIONAL_ID.top_values, undefined, 'no values for PII columns');
    const g = await call('profile_file', { path: 'legacy/grades.txt' });
    assert.equal(g.columns.find(x => x.name === 'EFF_DT').inferred_type, 'date:YYYYMMDD');
  });

  it('infers relationships across formats', () => {
    const job = rel('employees.csv', 'JOBCODE', 'job_codes.xlsx', 'JOBCODE');
    assert.ok(job); assert.equal(job.unmatched_rows, 11); assert.deepEqual([...job.unmatched_values].sort(), ['J-998', 'J-999']);
    assert.equal(rel('employees.csv', 'DEPTID', 'departments.json', 'deptId').match_pct, 100);
    assert.equal(rel('employees.csv', 'LOCATION', 'locations.xml', 'LocCode').match_pct, 100);
    assert.equal(rel('employees.csv', 'MGR_ID', 'employees.csv', 'EMPLID').cardinality, 'N:1 (self)');
    assert.equal(rel('comp_history.csv', 'EMPLID', 'employees.csv', 'EMPLID').unmatched_rows, 2);
    assert.ok(rel('bank_details.csv', 'EMPLID', 'employees.csv', 'EMPLID'));
    assert.ok(rel('job_codes.xlsx', 'GRADE', 'grades.txt', 'GRADE_CD'));
    assert.ok(rel('departments.json', 'location', 'locations.xml', 'LocCode'));
    assert.ok(rel('departments.json', 'parentDept', 'departments.json', 'deptId'));
  });

  it('suggests the right Oracle object for each file', () => {
    const top = p => file(p).objects[0].object_name;
    assert.equal(top('employees.csv'), 'Worker'); assert.equal(top('job_codes.xlsx'), 'Job'); assert.equal(top('grades.txt'), 'Grade');
    assert.equal(top('departments.json'), 'Department'); assert.equal(top('locations.xml'), 'Location');
    assert.equal(top('comp_history.csv'), 'Salary'); assert.equal(top('bank_details.csv'), 'PersonalPaymentMethod');
  });

  it('masks personal data in samples and row lookups', async () => {
    const s = await call('sample_rows', { path: 'legacy/employees.csv', n: 3 });
    assert.equal(s.masked, true);
    assert.match(s.rows[0].NATIONAL_ID, /^\*+\d{4}$/); assert.match(s.rows[0].BIRTHDATE, /^\*\*\*\*-\d{4}$/); assert.match(s.rows[0].FIRST_NM, /^\w\*\*\*$/);
    assert.equal(s.rows[0].EMPLID, 'E1001');
    const f = await call('find_rows', { path: 'legacy/employees.csv', column: 'JOBCODE', condition: 'not_in', other_path: 'legacy/job_codes.xlsx', other_column: 'JOBCODE' });
    assert.equal(f.count, 11); assert.equal(f.rows[0].record, 6);
    assert.equal((await call('find_rows', { path: 'legacy/employees.csv', column: 'LAST_NM', condition: 'blank' })).count, 3);
    assert.equal((await call('find_rows', { path: 'legacy/employees.csv', column: 'EMPLID', condition: 'duplicate' })).count, 6);
  });

  it('withholds personal values unless the tenant allows raw PII', async () => {
    const d = await call('profile_file', { path: 'legacy/departments.json' });
    assert.equal(d.columns.find(c => c.name === 'name').top_values, undefined, 'unique names are not value-counted');
    const b = await call('profile_file', { path: 'legacy/bank_details.csv' });
    const cls = Object.fromEntries(b.columns.map(c => [c.name, c.pii_class]));
    assert.equal(cls.IBAN, 'bank_account'); assert.equal(cls.HOLDER, 'name');
    assert.equal((await call('profile_file', { path: 'legacy/grades.txt' })).columns.find(c => c.name === 'GRADE_NM').pii_class, null);
    const raw = createFileTools(new Sandbox(tenant, root), { allowRawPii: true });
    const s = await callFileTool(raw, 'sample_rows', { path: 'legacy/employees.csv', n: 1 });
    assert.equal(s.masked, false); assert.match(s.rows[0].NATIONAL_ID, /^\d{3}-\d{2}-\d{4}$/);
    const sb = new Sandbox(tenant, root);
    assert.throws(() => sb.resolve('link/new.csv', { mustExist: false }), /escapes/);
    assert.ok(sb.resolve('legacy/new/out.csv', { mustExist: false }).endsWith('out.csv'));
  });

  it('serves the tools over MCP stdio, bound to the tenant sandbox', async () => {
    const t = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/server.js', import.meta.url))],
      env: { ...process.env, DATAWIZ_TENANT_ID: tenant, DATAWIZ_DATA_ROOT: root } });
    const c = new Client({ name: 't', version: '0' }); await c.connect(t);
    try {
      assert.ok((await c.listTools()).tools.length >= 7);
      const r = await c.callTool({ name: 'list_folder', arguments: { folder: 'legacy' } });
      assert.equal(JSON.parse(r.content[0].text).length, 8);
      const bad = await c.callTool({ name: 'profile_file', arguments: { path: '../../etc/hosts' } });
      assert.equal(bad.isError, true);
    } finally { await c.close(); }
  });
});

describe('template workbooks (banner rows, describing rows, summary sheets)', () => {
  it('reads the real header under a banner, drops Key Type / Data Type / Mandatory rows, skips the summary, and names banks, branches and accounts', async () => {
    const { profileTable } = await import('../src/profile.js');
    const { suggestObjects, catalogSignatures } = await import('../src/infer.js');
    const { Catalog } = await import('@datawiz/hdl');
    const wb = new ExcelJS.Workbook();
    const sheet = (name, cols, recs, attrs) => {
      const ws = wb.addWorksheet(name);
      ws.addRow(cols.map(() => `Back to Summary  |  ${name}`)); // a banner across every column
      ws.addRow(['Notes', ...cols]);
      ws.addRow(['Key Type', ...cols.map(() => 'User Key')]);
      ws.addRow(['Data Type', ...cols.map(() => 'String(30)')]);
      ws.addRow(['Mandatory', ...cols.map(() => 'Yes')]);
      ws.addRow([null, ...attrs]); // Oracle's attribute names
      for (const r of recs) ws.addRow([null, ...r]);
    };
    const s = wb.addWorksheet('Summary'); s.addRow(['Sheet', 'Purpose', 'Fields visible in reference']); s.addRow(['Bank', 'Bank master data', 'BankName, CountryCode']);
    sheet('Bank', ['Bank Name (case sensitive; same has to be used for Bank branch & account tabs)', 'Bank Number', '2 Letter Country Code'], [['Test Bank', '100', 'IN'], ['Other Bank', '200', 'IN']], ['BankName', 'BankNumber', 'CountryCode']);
    sheet('BankBranch', ['Bank Name', '2 Letter Country Code', 'Bank Branch Name', 'Bank Branch Number', 'Swift or BIC code (must be 8 or 11 digits)'], [['Test Bank', 'IN', 'Main', 'B1', 'TESTINBB']], ['BankName', 'CountryCode', 'BankBranchName', 'BankBranchNumber', 'EftSwiftCode']);
    sheet('Emp BankAccount', ['Person number – GPID', 'Bank Account Number', '2 Letter Country Code', 'Bank Name', 'Bank Branch Name'], [['E1', '12345678', 'IN', 'Test Bank', 'Main']], ['PersonNumber', 'AccountNumber', 'CountryCode', 'BankName', 'BankBranchName']);
    const dir = mkdtempSync(join(tmpdir(), 'dw-tpl-')), abs = join(dir, 'Payment_Method_Bank_Template.xlsx');
    writeFileSync(abs, Buffer.from(await wb.xlsx.writeBuffer()));
    const sheets = await dataSheets(abs);
    assert.deepEqual(sheets.map(x => x.name), ['Bank', 'BankBranch', 'Emp BankAccount'], 'the summary sheet is guidance');
    assert.equal(sheets[0].columns[2], 'Bank Number', 'the header is the row under the banner');
    assert.equal(sheets[0].rows.length, 2, 'Key Type, Data Type, Mandatory and attribute-name rows are not records');
    assert.equal(sheets[0].rows[0]['Bank Number'], '100');
    assert.equal(sheets[0].columns[1], 'BankName', 'a header cell that explains the column is named by its Oracle attribute');
    // The same template saved as CSV: explanations as headers, then key type, data type, mandatory and Oracle-name rows.
    const csv = join(dir, 'Simple Hire - National Id.csv');
    writeFileSync(csv, ['"Unique Key provided in worker sheet",Emp Country,"Oracle Person number\n(Can leave blank)","To be populated\n\'IN\' for India",National Identifier Type,National Identifier of the Employee',
      'User Key,,User Key,,National ID Lookup,', 'String,,String,String,String,', 'YES,,No,YES,YES,YES',
      'Unique ID,Emp Country,PersonNumber,LegislationCode,NationalIdentifierType,NationalIdentifierNumber', 'EMP1,IN,,IN,ORA_HRX_IN_PAN,X1', 'EMP2,DE,,DE,SIN,Y2'].join('\n'));
    const nid = await readTable(csv);
    assert.deepEqual(nid.columns, ['Unique ID', 'Emp Country', 'PersonNumber', 'LegislationCode', 'National Identifier Type', 'NationalIdentifierNumber']);
    assert.equal(nid.rows.length, 2, 'the four rows describing the columns are not people');
    const no = suggestObjects({ path: 'Simple Hire - National Id.csv', profiles: profileTable(nid).profiles }, {}, catalogSignatures(new Catalog().objects));
    assert.equal(no[0].object_name, 'PersonNationalIdentifier', JSON.stringify(no.slice(0, 3)));
    // A worker sheet whose last columns build HDL lines (METADATA|Worker|..., MERGE|Worker|...): still comma separated.
    const wcsv = join(dir, 'Simple Hire - Worker.csv');
    writeFileSync(wcsv, ['Unique Key,Worker Number,LastName,METADATA|Worker|SourceSystemId|StartDate,METADATA|PersonName|LastName', 'K1,1234,Pany,MERGE|Worker|K1|2026/04/01,MERGE|PersonName|Pany', 'K2,4567,Jacob,MERGE|Worker|K2|2026/04/01,MERGE|PersonName|Jacob'].join('\n'));
    const wt = await readTable(wcsv);
    assert.deepEqual(wt.columns, ['Unique Key', 'Worker Number', 'LastName'], 'split on commas; the HDL-building columns hold no data');
    assert.equal(wt.rows[1]['Worker Number'], '4567');
    const c = new Catalog(), want = { Bank: 'Bank', BankBranch: 'BankBranch', 'Emp BankAccount': 'ExternalBankAccount' };
    for (const x of sheets) {
      const prof = profileTable({ columns: x.columns, rows: x.rows });
      const o = suggestObjects({ path: `Payment_Method_Bank_Template - ${x.name}.csv`, profiles: prof.profiles }, {}, catalogSignatures(c.objects));
      assert.equal(o[0].object_name, want[x.name], `${x.name}: ${JSON.stringify(o)}`);
      assert.ok(o[0].confidence - (o[1]?.confidence ?? 0) >= 20, `${x.name}: a clear winner`);
    }
  });
});
