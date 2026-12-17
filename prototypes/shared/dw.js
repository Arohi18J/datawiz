/* DataWiz prototype kit: sample data, state, shared components. All data is sample data. */
window.DW = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = n => Number(n).toLocaleString('en-US');

  const tenants = [
    { id: 'brightline', name: 'Brightline Logistics', key: '7F3A', pod: 'brightline-test.fa.ocs.oraclecloud.com', folder: '/tenants/brightline/legacy/2026-12' },
    { id: 'halden', name: 'Halden Foods', key: 'C219', pod: 'halden-dev2.fa.ocs.oraclecloud.com', folder: '/tenants/halden/legacy/2026-11' }
  ];

  const files = [
    { name: 'employees.csv', fmt: 'CSV', rows: 1248, cols: 12, size: '412 KB', src: 'PeopleSoft 9.2 export', obj: ['Worker'], key: 'EMPLID' },
    { name: 'job_codes.xlsx', fmt: 'Excel', rows: 86, cols: 4, size: '18 KB', src: 'Sheet "JOBS"', obj: ['Job'], key: 'JOBCODE' },
    { name: 'grades.txt', fmt: 'Fixed width', rows: 18, cols: 4, size: '2 KB', src: 'Layout inferred: 6/30/10/10', obj: ['Grade'], key: 'GRADE_CD' },
    { name: 'departments.json', fmt: 'JSON', rows: 42, cols: 4, size: '9 KB', src: 'Array of objects', obj: ['Department'], key: 'deptId' },
    { name: 'locations.xml', fmt: 'XML', rows: 12, cols: 6, size: '7 KB', src: '<Location> elements', obj: ['Location'], key: 'LocCode' },
    { name: 'comp_history.csv', fmt: 'CSV', rows: 3904, cols: 5, size: '188 KB', src: 'Compensation rows', obj: ['Salary'], key: 'EMPLID+EFFDT' },
    { name: 'bank_details.csv', fmt: 'CSV', rows: 1190, cols: 5, size: '96 KB', src: 'Payroll bank file', obj: ['PersonalPaymentMethod'], key: 'EMPLID+SEQ' }
  ];

  const rels = [
    { from: 'employees.csv · JOBCODE', to: 'job_codes.xlsx · JOBCODE', match: 98.6, card: 'N:1', note: '18 rows have no match (J-998, J-999)' },
    { from: 'employees.csv · DEPTID', to: 'departments.json · deptId', match: 100, card: 'N:1', note: '' },
    { from: 'employees.csv · LOCATION', to: 'locations.xml · LocCode', match: 100, card: 'N:1', note: '' },
    { from: 'employees.csv · MGR_ID', to: 'employees.csv · EMPLID', match: 99.2, card: 'N:1 self', note: 'Supervisor hierarchy, 10 roots' },
    { from: 'job_codes.xlsx · GRADE', to: 'grades.txt · GRADE_CD', match: 100, card: 'N:1', note: '' },
    { from: 'comp_history.csv · EMPLID', to: 'employees.csv · EMPLID', match: 99.8, card: 'N:1', note: '8 rows for unknown employees' },
    { from: 'bank_details.csv · EMPLID', to: 'employees.csv · EMPLID', match: 100, card: 'N:1', note: '' },
    { from: 'departments.json · location', to: 'locations.xml · LocCode', match: 100, card: 'N:1', note: '' }
  ];

  // Oracle business objects in load order (level = dependency wave)
  const objects = [
    { name: 'Location', file: 'Location.dat', level: 1, total: 12, fail: 0, conf: 97 },
    { name: 'Grade', file: 'Grade.dat', level: 1, total: 18, fail: 0, conf: 95 },
    { name: 'Job', file: 'Job.dat', level: 2, total: 86, fail: 1, conf: 94 },
    { name: 'Department', file: 'Organization.dat', level: 2, total: 42, fail: 0, conf: 91 },
    { name: 'Worker', file: 'Worker.dat', level: 3, total: 1245, fail: 9, conf: 93 },
    { name: 'Salary', file: 'Salary.dat', level: 4, total: 3896, fail: 7, conf: 88 },
    { name: 'PersonalPaymentMethod', file: 'PersonalPaymentMethod.dat', level: 4, total: 1190, fail: 4, conf: 86 }
  ];

  const issues = [
    { id: 'V-101', obj: 'Worker', sev: 'err', title: 'Sex values are not Oracle lookup codes', file: 'employees.csv', col: 'SEX', rows: 1248, detail: 'Values "Male", "Female", "Unknown" found. HDL expects codes from lookup SEX.', rec: 'Map Male→M, Female→F, Unknown→ORA_HRX_U.', auto: true, sample: [['E1001', 'Male', 'M'], ['E1002', 'Female', 'F'], ['E1187', 'Unknown', 'ORA_HRX_U']] },
    { id: 'V-102', obj: 'Worker', sev: 'err', title: 'Duplicate employee IDs', file: 'employees.csv', col: 'EMPLID', rows: 3, detail: 'E1204, E1205 and E1311 each appear twice with different names.', rec: 'Keep the row with the later HIRE_DT and drop the other, or give the second row a new ID. Needs your decision.', auto: false, sample: [['E1204', 'Ana Ruiz / Ana Ruiz-Lopez', 'keep later row'], ['E1205', 'Tom Hale / Tom Hales', 'keep later row'], ['E1311', 'Li Wei / Wei Li', 'new ID E1311-B']] },
    { id: 'V-103', obj: 'Worker', sev: 'err', title: 'Job codes not found', file: 'employees.csv', col: 'JOBCODE', rows: 18, detail: 'J-998 (11 rows) and J-999 (7 rows) are not in job_codes.xlsx or in the Oracle pod.', rec: 'Map J-998 → J-210 "Warehouse Associate" and J-999 → J-305 "Driver Class A" (closest titles), or add both jobs to Job.dat.', auto: false, sample: [['E1033', 'J-998', 'J-210'], ['E1090', 'J-999', 'J-305'], ['E1141', 'J-998', 'J-210']] },
    { id: 'V-104', obj: 'Worker', sev: 'err', title: 'Last name missing', file: 'employees.csv', col: 'LAST_NM', rows: 9, detail: 'PersonName.LastName is mandatory in Oracle HCM.', rec: 'Fill in from bank_details.csv account-holder name (found for 6 of 9 rows); enter the other 3 by hand.', auto: false, sample: [['E1052', '', 'Okafor (bank file)'], ['E1077', '', 'Brandt (bank file)'], ['E1240', '', 'enter by hand']] },
    { id: 'V-105', obj: 'Worker', sev: 'warn', title: 'Ambiguous birth-date format', file: 'employees.csv', col: 'BIRTHDATE', rows: 37, detail: '37 dates such as 04/05/1988 could be DD/MM or MM/DD. 412 other rows in this column have a day above 12, so the column is DD/MM.', rec: 'Read as DD/MM/YYYY and convert to YYYY/MM/DD.', auto: true, sample: [['E1010', '04/05/1988', '1988/05/04'], ['E1022', '11/02/1979', '1979/02/11'], ['E1099', '07/08/1992', '1992/08/07']] },
    { id: 'V-106', obj: 'Worker', sev: 'warn', title: 'Invalid email addresses', file: 'employees.csv', col: 'EMAIL_ADDR', rows: 52, detail: 'Spaces, upper case, or missing domain.', rec: 'Trim and lower-case (fixes 47). The 5 without a domain will be left out of PersonEmail.', auto: true, sample: [['E1003', ' J.Smith@Brightline.com', 'j.smith@brightline.com'], ['E1015', 'mlee@', '(left out)'], ['E1066', 'A.Khan@brightline.com ', 'a.khan@brightline.com']] },
    { id: 'V-107', obj: 'Worker', sev: 'info', title: 'National IDs unmasked for a test pod', file: 'employees.csv', col: 'NATIONAL_ID', rows: 1248, detail: 'Target is a TEST instance. Policy recommends masking national IDs outside production.', rec: 'Replace with format-valid masked values (keeps the last 4 digits).', auto: true, sample: [['E1001', '123-45-6789', 'XXX-XX-6789'], ['E1002', '987-65-4321', 'XXX-XX-4321']] },
    { id: 'V-201', obj: 'Salary', sev: 'err', title: 'Currency missing', file: 'comp_history.csv', col: 'CURRENCY', rows: 21, detail: 'SalaryAmount needs a currency from the salary basis.', rec: 'Default from the employee\'s location country (all 21 are US → USD).', auto: true, sample: [['E1044 · 2023-04-01', '', 'USD'], ['E1102 · 2024-01-01', '', 'USD']] },
    { id: 'V-202', obj: 'Salary', sev: 'err', title: 'Salary starts before hire date', file: 'comp_history.csv', col: 'EFFDT', rows: 6, detail: 'DateFrom must be on or after the assignment start date.', rec: 'Move DateFrom to the hire date.', auto: true, sample: [['E1120', '2019-12-15', '2020-01-06'], ['E1208', '2021-02-01', '2021-02-08']] },
    { id: 'V-203', obj: 'Salary', sev: 'warn', title: 'Rows for unknown employees', file: 'comp_history.csv', col: 'EMPLID', rows: 8, detail: 'E0901–E0908 are not in employees.csv (terminated before 2015?).', rec: 'Exclude these rows from Salary.dat.', auto: true, sample: [['E0901', '2014-01-01', 'exclude'], ['E0905', '2014-07-01', 'exclude']] },
    { id: 'V-301', obj: 'PersonalPaymentMethod', sev: 'err', title: 'Payment split does not total 100%', file: 'bank_details.csv', col: 'PCT', rows: 11, detail: 'Employees with two accounts whose percentages add to 90% or 110%.', rec: 'Put the remainder on the primary account. Needs your confirmation per employee.', auto: false, sample: [['E1018', '60 + 30', '70 + 30'], ['E1150', '50 + 60', '40 + 60']] },
    { id: 'V-401', obj: 'Department', sev: 'err', title: 'Circular parent department', file: 'departments.json', col: 'parentDept', rows: 2, detail: 'D-OPS-EAST → D-OPS-NE → D-OPS-EAST.', rec: 'Set D-OPS-EAST parent to D-OPS (its parent in the 2025 org chart).', auto: false, sample: [['D-OPS-EAST', 'D-OPS-NE', 'D-OPS'], ['D-OPS-NE', 'D-OPS-EAST', 'D-OPS-EAST']] },
    { id: 'V-501', obj: 'Location', sev: 'warn', title: 'Postal code length', file: 'locations.xml', col: 'Postal', rows: 3, detail: 'US ZIP codes stored as 4 digits (leading zero lost in Excel).', rec: 'Left-pad to 5 digits.', auto: true, sample: [['LOC-BOS', '2110', '02110'], ['LOC-NWK', '7102', '07102']] }
  ];
  issues.forEach(i => { i.status = 'open'; i.note = ''; });

  const attrs = {
    Worker: ['SourceSystemId', 'PersonNumber', 'PersonName.FirstName', 'PersonName.LastName', 'PersonName.MiddleNames', 'Worker.DateOfBirth', 'PersonLegislativeData.Sex', 'PersonEmail.EmailAddress', 'WorkRelationship.StartDate', 'WorkRelationship.LegalEmployerName', 'Assignment.JobCode', 'Assignment.DepartmentName', 'Assignment.LocationCode', 'AssignmentSupervisor.ManagerPersonNumber', 'PersonNationalIdentifier.NationalIdentifierNumber', 'Assignment.ActionCode', '(do not migrate)'],
    Salary: ['SourceSystemId', 'AssignmentNumber', 'DateFrom', 'SalaryAmount', 'SalaryBasisName', 'ActionCode', 'ActionReasonCode', '(do not migrate)'],
    Job: ['SourceSystemId', 'JobCode', 'Name', 'EffectiveStartDate', 'SetCode', 'ValidGrade.GradeCode', 'ActiveStatus', '(do not migrate)'],
    Grade: ['SourceSystemId', 'GradeCode', 'GradeName', 'EffectiveStartDate', 'SetCode', '(do not migrate)'],
    Department: ['SourceSystemId', 'Name', 'ClassificationCode', 'EffectiveStartDate', 'LocationCode', 'ParentOrganizationName', '(do not migrate)'],
    Location: ['SourceSystemId', 'LocationCode', 'LocationName', 'AddressLine1', 'TownOrCity', 'Country', 'PostalCode', 'SetCode', '(do not migrate)'],
    PersonalPaymentMethod: ['SourceSystemId', 'AssignmentNumber', 'PersonalPaymentMethodCode', 'Percentage', 'BankAccountNumber', 'IBAN', '(do not migrate)']
  };
  const M = (src, tgt, conf, xf, ex) => ({ src, tgt, conf, xf, ex, ok: false });
  const maps = {
    Worker: [M('EMPLID', 'SourceSystemId', 99, 'as is (owner BRIGHTLINE_PS)', 'E1001'), M('EMPLID', 'PersonNumber', 96, 'strip "E" prefix', 'E1001 → 1001'), M('FIRST_NM', 'PersonName.FirstName', 99, 'trim, title case', 'JOHN → John'), M('LAST_NM', 'PersonName.LastName', 99, 'trim, title case', 'SMITH → Smith'), M('BIRTHDATE', 'Worker.DateOfBirth', 97, 'DD/MM/YYYY → YYYY/MM/DD', '04/05/1988 → 1988/05/04'), M('SEX', 'PersonLegislativeData.Sex', 92, 'value map (3 values)', 'Male → M'), M('EMAIL_ADDR', 'PersonEmail.EmailAddress', 98, 'trim, lower case; type W1', 'J.Smith@… → j.smith@…'), M('HIRE_DT', 'WorkRelationship.StartDate', 95, 'YYYY-MM-DD → YYYY/MM/DD', '2020-01-06 → 2020/01/06'), M('JOBCODE', 'Assignment.JobCode', 94, 'lookup Job.dat source key', 'J-210'), M('DEPTID', 'Assignment.DepartmentName', 84, 'lookup departments.json name', 'D-OPS → Operations'), M('LOCATION', 'Assignment.LocationCode', 90, 'as is', 'LOC-BOS'), M('MGR_ID', 'AssignmentSupervisor.ManagerPersonNumber', 81, 'strip "E" prefix', 'E1007 → 1007'), M('NATIONAL_ID', 'PersonNationalIdentifier.NationalIdentifierNumber', 86, 'masked (V-107); type SSN', 'XXX-XX-6789'), M('(constant)', 'WorkRelationship.LegalEmployerName', 62, 'constant "Brightline US LLC"', 'needs your check'), M('(constant)', 'Assignment.ActionCode', 88, 'constant HIRE', 'HIRE')],
    Salary: [M('EMPLID+EFFDT', 'SourceSystemId', 98, 'concat with "_"', 'E1001_2023-04-01'), M('EMPLID', 'AssignmentNumber', 90, '"E" + PersonNumber', 'E1001'), M('EFFDT', 'DateFrom', 96, 'YYYY-MM-DD → YYYY/MM/DD', '2023/04/01'), M('ANNUAL_RT', 'SalaryAmount', 94, 'number, 2 decimals', '64,500.00'), M('(constant)', 'SalaryBasisName', 70, 'constant "US Annual Salary"', 'needs your check'), M('REASON', 'ActionReasonCode', 74, 'value map MERIT→MERIT, PROMO→PROMOTION', 'PROMO → PROMOTION')],
    Job: [M('JOBCODE', 'SourceSystemId', 99, 'as is', 'J-210'), M('JOBCODE', 'JobCode', 99, 'as is', 'J-210'), M('DESCR', 'Name', 97, 'trim', 'Warehouse Associate'), M('EFFDT', 'EffectiveStartDate', 93, 'Excel serial → YYYY/MM/DD', '43831 → 2020/01/01'), M('GRADE', 'ValidGrade.GradeCode', 89, 'lookup Grade.dat', 'G4'), M('(constant)', 'SetCode', 80, 'constant COMMON', 'COMMON')],
    Grade: [M('GRADE_CD', 'GradeCode', 99, 'as is', 'G4'), M('GRADE_NM', 'GradeName', 97, 'trim', 'Grade 4'), M('EFF_DT', 'EffectiveStartDate', 95, 'YYYYMMDD → YYYY/MM/DD', '20200101 → 2020/01/01'), M('(constant)', 'SetCode', 80, 'constant COMMON', 'COMMON')],
    Department: [M('deptId', 'SourceSystemId', 99, 'as is', 'D-OPS'), M('name', 'Name', 98, 'as is', 'Operations'), M('(constant)', 'ClassificationCode', 85, 'constant DEPARTMENT', 'DEPARTMENT'), M('location', 'LocationCode', 91, 'as is', 'LOC-BOS'), M('parentDept', 'ParentOrganizationName', 78, 'lookup name; tree DEPT_TREE', 'Operations')],
    Location: [M('LocCode', 'LocationCode', 99, 'as is', 'LOC-BOS'), M('Address', 'AddressLine1', 96, 'as is', '1 Harbor St'), M('City', 'TownOrCity', 98, 'as is', 'Boston'), M('Country', 'Country', 97, 'ISO-2', 'USA → US'), M('Postal', 'PostalCode', 95, 'left-pad 5 (V-501)', '2110 → 02110')],
    PersonalPaymentMethod: [M('EMPLID+SEQ', 'SourceSystemId', 97, 'concat', 'E1001_1'), M('EMPLID', 'AssignmentNumber', 90, 'as is', 'E1001'), M('BANK', 'PersonalPaymentMethodCode', 72, 'constant "US Direct Deposit"', 'needs your check'), M('PCT', 'Percentage', 95, 'number', '70'), M('IBAN', 'BankAccountNumber', 83, 'encrypted in transit; last 4 shown', '••••4471')]
  };

  const state = {
    tenant: tenants[0], gates: { scope: null, fixes: null, mapping: null, submit: null },
    stage: 0, upload: null, transformed: false, mapObj: 'Worker'
  };
  const stages = ['Ingest', 'Discover', 'Pre-verify', 'Fix', 'Map', 'Transform', 'Upload', 'Results'];

  const subs = [];
  const on = f => subs.push(f);
  const emit = () => subs.forEach(f => { try { f(); } catch (e) { console.error(e); } });

  // ---------- helpers
  const sevChip = s => s === 'err' ? '<span class="chip err">Error</span>' : s === 'warn' ? '<span class="chip warn">Warning</span>' : '<span class="chip info">Info</span>';
  const statusChip = s => ({ open: '<span class="chip mut">Open</span>', auto: '<span class="chip ok">Auto-fixed</span>', manual: '<span class="chip ok">Fixed manually</span>', ignored: '<span class="chip mut">Ignored</span>' }[s]);
  const confBar = c => `<span class="conf"><i style="width:${c}%;background:${c >= 90 ? 'var(--ok)' : c >= 75 ? 'var(--warn)' : 'var(--err)'}"></i></span>${c}%`;
  const counts = (list = issues) => ({
    err: list.filter(i => i.sev === 'err' && i.status === 'open').length,
    warn: list.filter(i => i.sev === 'warn' && i.status === 'open').length,
    info: list.filter(i => i.sev === 'info' && i.status === 'open').length,
    done: list.filter(i => i.status !== 'open').length, all: list.length
  });
  const stageBar = cur => `<div class="stages">${stages.map((s, i) => `<span class="${i < cur ? 'done' : i === cur ? 'cur' : ''}">${i < cur ? '✓ ' : ''}${s}</span>`).join('')}</div>`;
  const logo = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="7" cy="6" rx="5" ry="2.5"/><path d="M2 6v8c0 1.4 2.2 2.5 5 2.5M12 6v4"/><path d="M13 15h9m-3-3 3 3-3 3"/></svg>';

  function topbar(name) {
    const protos = [['p1-wizard.html', '1 Wizard'], ['p2-copilot.html', '2 Copilot'], ['p3-command-center.html', '3 Command center'], ['p4-lineage.html', '4 Lineage'], ['p5-workbench.html', '5 Workbench']];
    return `<header class="top"><a class="logo" href="index.html" style="text-decoration:none">${logo}DataWiz</a><span style="opacity:.85">${esc(name)}</span><span class="sp"></span>
      <label class="lock" for="dwTenant">Customer</label><select id="dwTenant">${tenants.map(t => `<option value="${t.id}" ${t.id === state.tenant.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>
      <span class="lock" title="Data encrypted with this customer's own key; row-level security on"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>Isolated · key ••${esc(state.tenant.key)}</span>
      <select id="dwProto" aria-label="Switch prototype">${protos.map(([f, n]) => `<option value="${f}" ${location.pathname.endsWith(f) ? 'selected' : ''}>${n}</option>`).join('')}</select></header>`;
  }

  // ---------- discovery
  const filesTable = () => `<div class="scroll"><table class="stack"><thead><tr><th>File</th><th>Format</th><th class="n">Rows</th><th class="n">Cols</th><th>Key</th><th>Detected as</th></tr></thead><tbody>
    ${files.map(f => `<tr><td data-l="File"><b>${esc(f.name)}</b><div class="small mut">${esc(f.src)} · ${esc(f.size)}</div></td><td data-l="Format">${esc(f.fmt)}</td><td data-l="Rows" class="n">${fmt(f.rows)}</td><td data-l="Cols" class="n">${f.cols}</td><td data-l="Key"><code>${esc(f.key)}</code></td><td data-l="Detected as">${f.obj.map(o => `<span class="chip info">${esc(o)}</span>`).join(' ')}</td></tr>`).join('')}</tbody></table></div>`;
  const relsTable = () => `<div class="scroll"><table class="stack"><thead><tr><th>From</th><th>To</th><th>Type</th><th class="n">Match</th><th>Note</th></tr></thead><tbody>
    ${rels.map(r => `<tr><td data-l="From"><code>${esc(r.from)}</code></td><td data-l="To"><code>${esc(r.to)}</code></td><td data-l="Type">${esc(r.card)}</td><td data-l="Match" class="n">${r.match}%</td><td data-l="Note" class="small ${r.note ? '' : 'mut'}">${esc(r.note || '—')}</td></tr>`).join('')}</tbody></table></div>`;
  const scopeList = () => `<div class="scroll"><table class="stack"><thead><tr><th>Migrate</th><th>Oracle business object</th><th>Source</th><th class="n">Records</th><th class="n">Confidence</th><th class="n">Load wave</th></tr></thead><tbody>
    ${objects.map(o => `<tr><td data-l="Migrate"><input type="checkbox" checked aria-label="Include ${esc(o.name)}"></td><td data-l="Object"><b>${esc(o.name)}</b> <span class="mut small">${esc(o.file)}</span></td><td data-l="Source" class="small">${esc(files.find(f => f.obj.includes(o.name)).name)}</td><td data-l="Records" class="n">${fmt(o.total)}</td><td data-l="Confidence" class="n">${confBar(o.conf)}</td><td data-l="Wave" class="n">${o.level}</td></tr>`).join('')}</tbody></table></div>`;

  // ---------- issues
  function issueCard(i) {
    const resolved = i.status !== 'open';
    return `<div class="iss ${resolved ? 'resolved' : i.sev}" id="iss-${i.id}">
      <div class="hd">${sevChip(i.sev)}<b>${esc(i.title)}</b>${statusChip(i.status)}<span class="small mut">${esc(i.id)} · ${esc(i.obj)}</span></div>
      <div class="small mut"><code>${esc(i.file)} · ${esc(i.col)}</code> · ${fmt(i.rows)} rows · ${esc(i.detail)}</div>
      <div class="rec"><b>Recommended:</b> ${esc(i.rec)}</div>
      ${i.note ? `<div class="small"><b>Your fix:</b> ${esc(i.note)}</div>` : ''}
      <div class="row">${resolved ? `<button class="btn sm" data-act="undo" data-id="${i.id}">Undo</button>` :
        `${i.auto ? `<button class="btn sm pri" data-act="auto" data-id="${i.id}">Apply fix</button>` : ''}
         <button class="btn sm" data-act="manual" data-id="${i.id}">Fix manually</button>
         ${i.sev !== 'err' ? `<button class="btn sm" data-act="ignore" data-id="${i.id}">Ignore</button>` : ''}
         <button class="btn sm" data-act="dl" data-id="${i.id}">Download ${fmt(i.rows)} rows</button>`}</div></div>`;
  }
  function issuesBlock(obj) {
    const list = obj ? issues.filter(i => i.obj === obj) : issues;
    const c = counts(list);
    return `<div class="row" style="margin-bottom:10px"><span class="chip err">${c.err} errors open</span><span class="chip warn">${c.warn} warnings</span><span class="chip info">${c.info} info</span><span class="chip ok">${c.done}/${c.all} resolved</span><span style="flex:1"></span>
      <button class="btn sm pri" data-act="auto-all" ${list.some(i => i.auto && i.status === 'open') ? '' : 'disabled'}>Apply all ${list.filter(i => i.auto && i.status === 'open').length} automatic fixes</button></div>
      ${list.map(issueCard).join('') || '<p class="mut">No issues for this object.</p>'}`;
  }

  // ---------- mapping
  function mappingTable(obj) {
    const rows = maps[obj] || [];
    return `<div class="scroll"><table class="stack"><thead><tr><th>Legacy field</th><th>Oracle HDL attribute</th><th>Transformation</th><th>Example</th><th class="n">Confidence</th><th></th></tr></thead><tbody>
      ${rows.map((m, k) => `<tr ${m.conf < 75 && !m.ok ? 'style="background:var(--warnbg)"' : ''}><td data-l="Legacy"><code>${esc(m.src)}</code></td><td data-l="Oracle"><code>${esc(m.tgt)}</code>${m.edited ? ' <span class="chip info">edited</span>' : ''}</td><td data-l="Transform" class="small">${esc(m.xf)}</td><td data-l="Example" class="small mono">${esc(m.ex)}</td><td data-l="Confidence" class="n">${confBar(m.conf)}</td><td><button class="btn sm" data-act="edit-map" data-obj="${esc(obj)}" data-k="${k}">Edit</button></td></tr>`).join('')}
      </tbody></table></div><div class="row" style="margin-top:8px"><button class="btn sm" data-act="add-map" data-obj="${esc(obj)}">+ Add mapping</button><span class="small mut">Rows under 75% are highlighted for review. Edits are saved as reusable rules for this customer only.</span></div>`;
  }
  const mapObjTabs = (cur, act = 'map-tab') => `<div class="tabs">${Object.keys(maps).map(o => `<button class="${o === cur ? 'on' : ''}" data-act="${act}" data-obj="${esc(o)}">${esc(o)} <span class="mut small">${maps[o].length}</span></button>`).join('')}</div>`;

  // ---------- HDL
  function hdl(obj) {
    if (obj === 'Worker') return `METADATA|Worker|SourceSystemOwner|SourceSystemId|EffectiveStartDate|PersonNumber|DateOfBirth|ActionCode
MERGE|Worker|BRIGHTLINE_PS|E1001|2020/01/06|1001|1988/05/04|HIRE
MERGE|Worker|BRIGHTLINE_PS|E1002|2019/03/11|1002|1979/02/11|HIRE
METADATA|PersonName|SourceSystemOwner|SourceSystemId|PersonId(SourceSystemId)|EffectiveStartDate|LegislationCode|NameType|FirstName|LastName
MERGE|PersonName|BRIGHTLINE_PS|E1001_NAME|E1001|2020/01/06|US|GLOBAL|John|Smith
MERGE|PersonName|BRIGHTLINE_PS|E1002_NAME|E1002|2019/03/11|US|GLOBAL|Maria|Lopez
METADATA|WorkRelationship|SourceSystemOwner|SourceSystemId|PersonId(SourceSystemId)|LegalEmployerName|DateStart|WorkerType|PrimaryFlag
MERGE|WorkRelationship|BRIGHTLINE_PS|E1001_WR|E1001|Brightline US LLC|2020/01/06|E|Y
METADATA|Assignment|SourceSystemOwner|SourceSystemId|WorkTermsAssignmentId(SourceSystemId)|EffectiveStartDate|AssignmentNumber|JobCode|LocationCode|ActionCode
MERGE|Assignment|BRIGHTLINE_PS|E1001_ASG|E1001_WT|2020/01/06|E1001|J-210|LOC-BOS|HIRE`;
    if (obj === 'Salary') return `METADATA|Salary|SourceSystemOwner|SourceSystemId|AssignmentNumber|DateFrom|SalaryAmount|SalaryBasisName|ActionCode|ActionReasonCode
MERGE|Salary|BRIGHTLINE_PS|E1001_2023-04-01|E1001|2023/04/01|64500.00|US Annual Salary|CHANGE_SALARY|MERIT
MERGE|Salary|BRIGHTLINE_PS|E1001_2024-04-01|E1001|2024/04/01|67400.00|US Annual Salary|CHANGE_SALARY|MERIT`;
    const m = maps[obj] || [];
    return `METADATA|${obj}|SourceSystemOwner|${m.map(x => x.tgt).filter(t => !t.includes('.')).join('|')}\nMERGE|${obj}|BRIGHTLINE_PS|${m.filter(x => !x.tgt.includes('.')).map(x => x.ex.split('→').pop().trim()).join('|')}`;
  }
  const hdlFiles = () => `<div class="scroll"><table class="stack"><thead><tr><th>HDL file</th><th class="n">MERGE lines</th><th>Checks</th><th class="n">Size</th></tr></thead><tbody>
    ${objects.map(o => `<tr><td data-l="File"><code>${esc(o.file)}</code></td><td data-l="Lines" class="n">${fmt(o.name === 'Worker' ? o.total * 5 : o.total)}</td><td data-l="Checks"><span class="chip ok">Structure ✓</span> <span class="chip ok">Keys ✓</span> <span class="chip ok">UTF-8 ✓</span></td><td data-l="Size" class="n">${Math.max(2, Math.round(o.total * (o.name === 'Worker' ? 0.9 : 0.12)))} KB</td></tr>`).join('')}
    </tbody></table></div><p class="small mut">Packaged as <code>BRIGHTLINE_HDL_20261211_01.zip</code> · 1.4 MB · SHA-256 9c1e…a07b</p>`;

  // ---------- upload simulation
  function startUpload(speed = 1) {
    if (state.upload && !state.upload.finished) return;
    const u = state.upload = { started: Date.now(), requestId: '300000214587291', contentId: 'UCMFA00418822', phase: 'Uploading file', finished: false, pct: 0,
      objs: objects.map(o => ({ name: o.name, total: o.total, done: 0, failed: 0, phase: 'Queued', level: o.level, fail: o.fail })) };
    emit();
    let t = 0;
    const tick = () => {
      t++;
      if (t < 4) { u.phase = 'Uploading file to Oracle (REST uploadFile)'; u.pct = t * 2; emit(); return setTimeout(tick, 350 / speed); }
      u.phase = 'HDL import and load running';
      const lvl = Math.min(...u.objs.filter(o => o.phase !== 'Completed').map(o => o.level));
      u.objs.forEach(o => {
        if (o.level !== lvl || o.phase === 'Completed') return;
        o.phase = o.done < o.total * 0.4 ? 'Importing' : 'Loading';
        o.done = Math.min(o.total, o.done + Math.ceil(o.total / 7));
        o.failed = Math.round(o.fail * o.done / o.total);
        if (o.done >= o.total) o.phase = 'Completed';
      });
      const all = u.objs.reduce((a, o) => a + o.total, 0), done = u.objs.reduce((a, o) => a + o.done, 0);
      u.pct = Math.round(6 + 94 * done / all);
      if (u.objs.every(o => o.phase === 'Completed')) { u.finished = true; u.phase = 'Completed'; u.pct = 100; emit(); toast('Upload complete: results are ready'); return; }
      emit(); setTimeout(tick, 450 / speed);
    };
    setTimeout(tick, 300);
  }
  function progressBlock() {
    const u = state.upload;
    if (!u) return '<p class="mut">Not submitted yet.</p>';
    const left = u.objs.reduce((a, o) => a + o.total - o.done, 0);
    return `<div class="row" style="justify-content:space-between"><b>${esc(u.phase)}</b><span class="small mut">Data set ${u.requestId} · content ${u.contentId}</span></div>
      <div class="bar big" role="progressbar" aria-valuenow="${u.pct}" aria-valuemin="0" aria-valuemax="100" style="margin:8px 0 4px"><i style="width:${u.pct}%"></i></div>
      <div class="row small" style="justify-content:space-between"><span><b>${u.pct}%</b> complete</span><span>${fmt(left)} records left</span></div>
      <div class="scroll" style="margin-top:10px"><table class="stack"><thead><tr><th>Business object</th><th>Phase</th><th style="width:30%">Progress</th><th class="n">Loaded</th><th class="n">Left</th><th class="n">Errors</th></tr></thead><tbody>
      ${u.objs.map(o => `<tr><td data-l="Object"><b>${esc(o.name)}</b></td><td data-l="Phase">${o.phase === 'Completed' ? '<span class="chip ok">Completed</span>' : o.phase === 'Queued' ? '<span class="chip mut">Queued</span>' : `<span class="chip info">${o.phase}</span>`}</td><td data-l="Progress"><div class="bar ${o.phase === 'Completed' ? 'ok' : ''}"><i style="width:${Math.round(100 * o.done / o.total)}%"></i></div></td><td data-l="Loaded" class="n">${fmt(o.done - o.failed)}</td><td data-l="Left" class="n">${fmt(o.total - o.done)}</td><td data-l="Errors" class="n" style="color:${o.failed ? 'var(--err)' : 'inherit'}">${o.failed}</td></tr>`).join('')}
      </tbody></table></div>`;
  }
  function resultsBlock() {
    const u = state.upload;
    if (!u || !u.finished) return '<p class="mut">Results appear when the upload completes.</p>';
    const tot = u.objs.reduce((a, o) => a + o.total, 0), fl = u.objs.reduce((a, o) => a + o.failed, 0);
    return `<div class="kv" style="margin-bottom:12px"><div><b>${fmt(tot - fl)}</b><span>records loaded</span></div><div><b style="color:var(--err)">${fl}</b><span>records failed</span></div><div><b>${(100 * (tot - fl) / tot).toFixed(2)}%</b><span>success rate</span></div><div><b>4 min 12 s</b><span>Oracle run time</span></div></div>
      <div class="scroll"><table class="stack"><thead><tr><th>Business object</th><th class="n">Total</th><th class="n">Success</th><th class="n">Errors</th><th></th></tr></thead><tbody>
      ${u.objs.map(o => `<tr><td data-l="Object"><b>${esc(o.name)}</b></td><td data-l="Total" class="n">${fmt(o.total)}</td><td data-l="Success" class="n"><button class="lnk s" data-act="rec" data-obj="${esc(o.name)}" data-k="ok">${fmt(o.total - o.failed)}</button></td><td data-l="Errors" class="n">${o.failed ? `<button class="lnk e" data-act="rec" data-obj="${esc(o.name)}" data-k="err">${o.failed}</button>` : '<span class="mut">0</span>'}</td><td>${o.failed ? `<button class="btn sm" data-act="resubmit" data-obj="${esc(o.name)}">Fix &amp; re-submit failed</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div><p class="small mut">Counts are links: open the record list with Oracle's message for each failed row.</p>`;
  }

  // ---------- record drill-down
  const fn = ['John', 'Maria', 'Wei', 'Aisha', 'Tom', 'Priya', 'Carlos', 'Emma', 'Kofi', 'Hana', 'Luis', 'Sara', 'Ivan', 'Grace', 'Omar', 'Mei'];
  const ln = ['Smith', 'Lopez', 'Li', 'Khan', 'Hale', 'Nair', 'Diaz', 'Brandt', 'Mensah', 'Sato', 'Ortiz', 'Berg', 'Petrov', 'Okafor', 'Haddad', 'Chen'];
  const errMsgs = {
    Job: [['J-405', 'The value LEGACY for the attribute SetCode is not valid. Specify a valid reference data set code.', 'Change SetCode to COMMON and re-submit.']],
    Worker: [['E1033', 'The person number 1033 already exists.', 'Was hired in an earlier test load. Use SourceSystemId E1033 with MERGE, or delete the earlier record.'], ['E1052', 'You must provide a value for the LastName attribute.', 'Last name is still blank after the bank-file fill. Enter it.'], ['E1104', 'The value LOC-STL for the attribute LocationCode is not valid as of 2018/02/01.', 'Location starts 2019/01/01. Back-date Location or move the hire date.'], ['E1129', 'The supervisor E1500 does not have an active assignment on 2021/06/14.', 'Load the supervisor first or clear ManagerPersonNumber.'], ['E1166', 'The national identifier XXX-XX-0012 is not in a valid format for US.', 'Masked value failed the SSN check. Use a format-valid mask.'], ['E1188', 'The date of birth 2009/04/04 makes the person younger than the minimum age.', 'Source date likely wrong (2009 vs 1990). Confirm with HR.'], ['E1213', 'The value J-305 for the attribute JobCode is not valid as of 2017/08/21.', 'Job J-305 starts 2018/01/01. Back-date the job.'], ['E1260', 'The legal employer Brightline Canada Inc is not valid.', 'Map to "Brightline Canada ULC".'], ['E1302', 'An assignment status of ACTIVE_NO_PROCESS is not valid for this legislation.', 'Use ACTIVE_PROCESS.']],
    Salary: [['E1033_2023-04-01', 'The parent assignment E1033 was not loaded.', 'Fixes itself when the Worker error E1033 is fixed.'], ['E1052_2024-01-01', 'The parent assignment E1052 was not loaded.', 'Fixes itself when Worker E1052 is fixed.'], ['E1077_2022-07-01', 'The salary amount 412000.00 is outside the range for grade G4 (38000–96000).', 'Possible extra zero: 41200.00?'], ['E1104_2023-01-01', 'The parent assignment E1104 was not loaded.', 'Fixes itself with Worker E1104.'], ['E1129_2024-04-01', 'The parent assignment E1129 was not loaded.', 'Fixes itself with Worker E1129.'], ['E1166_2023-04-01', 'The parent assignment E1166 was not loaded.', 'Fixes itself with Worker E1166.'], ['E1240_2021-10-01', 'A salary record already exists on 2021/10/01.', 'Two rows with the same date; keep the later one.']],
    PersonalPaymentMethod: [['E1033_1', 'The parent assignment E1033 was not loaded.', 'Fixes itself with Worker E1033.'], ['E1150_1', 'The total percentage for the payment methods is not 100.', 'Was confirmed as 40 + 60 but the second row was dropped. Re-check.'], ['E1188_1', 'The bank account is not valid: routing number 01100001 failed the check digit.', 'Ask payroll for the correct routing number.'], ['E1302_2', 'The parent assignment E1302 was not loaded.', 'Fixes itself with Worker E1302.']]
  };
  function openRecords(obj, kind, page = 0) {
    const o = state.upload.objs.find(x => x.name === obj);
    let html;
    if (kind === 'err') {
      const list = (errMsgs[obj] || []).slice(0, o.failed);
      html = `<p class="small mut">${list.length} failed records · message text as returned by Oracle HCM Data Loader</p>
      <table class="stack"><thead><tr><th>Source key</th><th>Oracle message</th><th>Suggested fix</th><th></th></tr></thead><tbody>
      ${list.map(([k, m, f]) => `<tr><td data-l="Key"><code>${esc(k)}</code></td><td data-l="Message" style="color:var(--err)">${esc(m)}</td><td data-l="Fix" class="small">${esc(f)}</td><td><button class="btn sm" data-act="toast" data-msg="Opened ${esc(k)} for editing">Edit</button></td></tr>`).join('')}</tbody></table>
      <div class="row" style="margin-top:12px"><button class="btn pri" data-act="resubmit" data-obj="${esc(obj)}">Re-submit ${list.length} fixed rows</button><button class="btn" data-act="toast" data-msg="Error report copied">Copy error report</button></div>`;
    } else {
      const n = o.total - o.failed, per = 25, from = page * per;
      let s = obj.length * 7 + page;
      const r = () => (s = s * 16807 % 2147483647) / 2147483647;
      const rows = Array.from({ length: Math.min(per, n - from) }, (_, k) => {
        const idx = from + k;
        const key = obj === 'Worker' ? `E${1001 + idx}` : obj === 'Salary' ? `E${1001 + (idx >> 2)}_${2021 + idx % 4}-04-01` : obj === 'Job' ? `J-${100 + idx * 3}` : obj === 'Location' ? `LOC-${['BOS', 'NWK', 'STL', 'DAL', 'ATL', 'SEA', 'CHI', 'DEN', 'PHX', 'MIA', 'PDX', 'SLC'][idx % 12]}` : obj === 'Grade' ? `G${idx + 1}` : obj === 'Department' ? `D-${idx + 10}` : `E${1001 + idx}_1`;
        const name = ['Worker', 'Salary', 'PersonalPaymentMethod'].includes(obj) ? `${fn[Math.floor(r() * 16)]} ${ln[Math.floor(r() * 16)]}` : key;
        return `<tr><td data-l="Key"><code>${esc(key)}</code></td><td data-l="Name">${esc(name)}</td><td data-l="Oracle id" class="mono">${300000100000000 + Math.floor(r() * 9e8)}</td><td data-l="Status"><span class="chip ok">Loaded</span></td></tr>`;
      }).join('');
      html = `<p class="small mut">${fmt(n)} records loaded · showing ${from + 1}–${Math.min(n, from + per)}</p><table class="stack"><thead><tr><th>Source key</th><th>Name</th><th>Oracle id</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>
      <div class="row" style="margin-top:10px"><button class="btn sm" data-act="rec-page" data-obj="${esc(obj)}" data-k="${page - 1}" ${page ? '' : 'disabled'}>Previous</button><button class="btn sm" data-act="rec-page" data-obj="${esc(obj)}" data-k="${page + 1}" ${from + per < n ? '' : 'disabled'}>Next</button></div>`;
    }
    drawer(`${obj}: ${kind === 'err' ? 'failed records' : 'loaded records'}`, html);
  }

  // ---------- overlays
  let ov, dr, md, ts;
  function ensure() {
    if (ov) return;
    document.body.insertAdjacentHTML('beforeend', '<div class="ov" id="dwOv"></div><aside class="drawer" id="dwDr" aria-label="Details"><header><h2 id="dwDrT"></h2><span style="flex:1"></span><button class="btn sm" data-act="close">Close</button></header><div class="body" id="dwDrB"></div></aside><div class="modal" id="dwMd" role="dialog" aria-modal="true"></div><div class="toast" id="dwTs" role="status"></div>');
    ov = document.getElementById('dwOv'); dr = document.getElementById('dwDr'); md = document.getElementById('dwMd'); ts = document.getElementById('dwTs');
    ov.onclick = close;
  }
  function drawer(t, html) { ensure(); document.getElementById('dwDrT').textContent = t; document.getElementById('dwDrB').innerHTML = html; dr.classList.add('open'); ov.classList.add('open'); }
  function modal(html) { ensure(); md.innerHTML = html; md.classList.add('open'); ov.classList.add('open'); md.querySelector('input,select,textarea,button')?.focus(); }
  function close() { dr?.classList.remove('open'); md?.classList.remove('open'); ov?.classList.remove('open'); }
  function toast(m) { ensure(); ts.textContent = m; ts.classList.add('on'); clearTimeout(ts._t); ts._t = setTimeout(() => ts.classList.remove('on'), 2400); }

  const gateNames = { scope: 'migration scope', fixes: 'pre-verification fixes', mapping: 'field mapping', submit: 'upload to Oracle' };
  function approve(gate, after) {
    const extra = gate === 'fixes' && counts().err ? `<p style="color:var(--err)"><b>${counts().err} errors are still open.</b> Resolve them first, or approve to exclude the affected rows from the load.</p>` : '';
    const sub = gate === 'submit' ? `<div class="field"><label for="dwPod">Target instance</label><select id="dwPod"><option>${esc(state.tenant.pod)} (TEST)</option></select></div><div class="field"><label for="dwMode">Transport</label><select id="dwMode"><option>REST dataLoadDataSets (recommended, 1.4 MB)</option><option>SOAP HCMDataLoader via UCM</option></select></div>` : '';
    modal(`<h2>Approve ${gateNames[gate]}</h2><p class="mut small">This decision is recorded in the audit log with your name and the time, and the agent cannot pass this gate without it.</p>${extra}${sub}
      <div class="field"><label for="dwCm">Comment (optional)</label><input id="dwCm" placeholder="e.g. Checked with HR lead"></div>
      <div class="row" style="justify-content:flex-end"><button class="btn" data-act="close">Cancel</button><button class="btn gate" id="dwOk">Approve</button></div>`);
    document.getElementById('dwOk').onclick = () => { state.gates[gate] = { by: 'R. Iyer (consultant)', at: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }; close(); toast(`Approved: ${gateNames[gate]}`); emit(); after && after(); };
  }

  function manualFix(id) {
    const i = issues.find(x => x.id === id);
    modal(`<h2>Fix manually · ${esc(i.id)}</h2><p class="small">${esc(i.title)} <span class="mut">(${esc(i.col)})</span></p>
      <table><thead><tr><th>Row</th><th>Current</th><th>New value</th></tr></thead><tbody>
      ${i.sample.map((s, k) => `<tr><td><code>${esc(s[0])}</code></td><td class="mono">${esc(s[1]) || '<span class="mut">blank</span>'}</td><td><input id="mf${k}" value="${esc(s[2].startsWith('(') || s[2].startsWith('enter') ? '' : s[2])}" style="width:100%;border:1px solid var(--line);border-radius:6px;padding:6px;font-size:16px;background:var(--card)" aria-label="New value for ${esc(s[0])}"></td></tr>`).join('')}</tbody></table>
      <p class="small mut">Showing ${i.sample.length} of ${fmt(i.rows)} rows. For bulk edits, download the rows, correct them in Excel and upload the file back.</p>
      <div class="row"><button class="btn sm" data-act="toast" data-msg="Downloaded ${esc(i.id)}_rows.xlsx">Download rows</button><label class="btn sm" for="dwUp">Upload corrected file</label><input type="file" id="dwUp" hidden></div>
      <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" data-act="close">Cancel</button><button class="btn pri" id="dwSave">Save fix</button></div>`);
    document.getElementById('dwUp').onchange = e => { if (e.target.files[0]) toast(`Read ${e.target.files[0].name}; re-validating`); };
    document.getElementById('dwSave').onclick = () => { i.status = 'manual'; i.note = i.sample.map((s, k) => `${s[0]} → ${document.getElementById('mf' + k).value || '(blank)'}`).join('; '); close(); toast(`${i.id} fixed manually`); emit(); };
  }
  function editMap(obj, k) {
    const isNew = k === -1, m = isNew ? { src: '', tgt: attrs[obj][0], xf: 'as is', conf: 100, ex: '' } : maps[obj][k];
    modal(`<h2>${isNew ? 'Add' : 'Edit'} mapping · ${esc(obj)}</h2>
      <div class="field"><label for="emS">Legacy field</label><input id="emS" value="${esc(m.src)}"></div>
      <div class="field"><label for="emT">Oracle HDL attribute</label><select id="emT">${attrs[obj].map(a => `<option ${a === m.tgt ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select></div>
      <div class="field"><label for="emX">Transformation rule</label><input id="emX" value="${esc(m.xf)}"><span class="small mut">Plain words or an expression, e.g. <code>upper(trim(x))</code>, <code>date(x,'DD/MM/YYYY')</code>, <code>map(x,{Male:M})</code></span></div>
      ${isNew ? '' : `<p class="small mut">Agent's reason (${m.conf}%): name and sample values match; the same mapping was approved for this customer's earlier test load.</p>`}
      <div class="row" style="justify-content:flex-end"><button class="btn" data-act="close">Cancel</button><button class="btn pri" id="emOk">Save</button></div>`);
    document.getElementById('emOk').onclick = () => {
      const v = { src: document.getElementById('emS').value || '(constant)', tgt: document.getElementById('emT').value, xf: document.getElementById('emX').value, conf: 100, ex: m.ex || '—', edited: true };
      if (isNew) maps[obj].push(v); else maps[obj][k] = v;
      close(); toast('Mapping saved'); emit();
    };
  }

  // ---------- events
  document.addEventListener('click', e => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const a = b.dataset.act, id = b.dataset.id, i = id && issues.find(x => x.id === id);
    if (a === 'auto') { i.status = 'auto'; toast(`${id}: fix applied to ${fmt(i.rows)} rows`); emit(); }
    else if (a === 'manual') manualFix(id);
    else if (a === 'ignore') { i.status = 'ignored'; emit(); }
    else if (a === 'undo') { i.status = 'open'; i.note = ''; emit(); }
    else if (a === 'dl') toast(`Downloaded ${id}_affected_rows.xlsx (${fmt(i.rows)} rows)`);
    else if (a === 'auto-all') { const l = issues.filter(x => x.auto && x.status === 'open' && (!b.dataset.obj || x.obj === b.dataset.obj)); l.forEach(x => x.status = 'auto'); toast(`${l.length} automatic fixes applied`); emit(); }
    else if (a === 'edit-map') editMap(b.dataset.obj, +b.dataset.k);
    else if (a === 'add-map') editMap(b.dataset.obj, -1);
    else if (a === 'map-tab') { state.mapObj = b.dataset.obj; emit(); }
    else if (a === 'rec') openRecords(b.dataset.obj, b.dataset.k);
    else if (a === 'rec-page') openRecords(b.dataset.obj, 'ok', +b.dataset.k);
    else if (a === 'resubmit') { close(); toast(`Re-submitted failed ${b.dataset.obj} rows as a new data set`); }
    else if (a === 'close') close();
    else if (a === 'toast') toast(b.dataset.msg);
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
  document.addEventListener('change', e => {
    if (e.target.id === 'dwProto') location.href = e.target.value;
    if (e.target.id === 'dwTenant') { state.tenant = tenants.find(t => t.id === e.target.value); toast(`Switched to ${state.tenant.name}: separate database rows, files and key`); emit(); }
  });

  return { esc, fmt, tenants, files, rels, objects, issues, maps, attrs, state, stages, on, emit, sevChip, statusChip, confBar, counts, stageBar, topbar,
    filesTable, relsTable, scopeList, issueCard, issuesBlock, mappingTable, mapObjTabs, hdl, hdlFiles, startUpload, progressBlock, resultsBlock, openRecords,
    drawer, modal, close, toast, approve, manualFix, editMap };
})();
