// Builds a realistic legacy HR folder (sample data, deterministic) with known defects for tests and demos.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ExcelJS from 'exceljs';

export const N_EMP = 120;
const FN = ['John', 'Maria', 'Wei', 'Aisha', 'Tom', 'Priya', 'Carlos', 'Emma', 'Kofi', 'Hana', 'Luis', 'Sara'];
const LN = ['Smith', 'Lopez', 'Li', 'Khan', 'Hale', 'Nair', 'Diaz', 'Brandt', 'Mensah', 'Sato', 'Ortiz', 'Berg'];
const LOCS = [['LOC-BOS', '1 Harbor St', 'Boston', 'US', '02110'], ['LOC-NWK', '9 Ferry Rd', 'Newark', 'US', '07102'], ['LOC-STL', '400 Arch Ave', 'St Louis', 'US', '63101'], ['LOC-DAL', '22 Elm St', 'Dallas', 'US', '75201']];
const DEPTS = [['D-OPS', 'Operations', '', 'LOC-BOS'], ['D-FIN', 'Finance', '', 'LOC-NWK'], ['D-HR', 'People', '', 'LOC-BOS'], ['D-LOG', 'Logistics', 'D-OPS', 'LOC-STL'], ['D-IT', 'Technology', '', 'LOC-DAL'], ['D-OPS-EAST', 'Ops East', 'D-OPS', 'LOC-BOS']];
const GRADES = [['G1', 'Grade 1', '20200101'], ['G2', 'Grade 2', '20200101'], ['G3', 'Grade 3', '20200101'], ['G4', 'Grade 4', '20200101']];
const JOBS = [['J-120', 'Accountant', 'G3'], ['J-150', 'HR Partner', 'G3'], ['J-210', 'Warehouse Associate', 'G1'], ['J-305', 'Driver Class A', 'G2'], ['J-410', 'Engineer', 'G4']];

export async function buildLegacyFolder(dir) {
  mkdirSync(dir, { recursive: true });
  const emp = [];
  for (let i = 0; i < N_EMP; i++) {
    const id = `E${1001 + i}`;
    const day = (i * 7) % 28 + 1, mon = (i * 5) % 12 + 1, yr = 1970 + (i % 30);
    emp.push({
      EMPLID: id, FIRST_NM: FN[i % 12], LAST_NM: LN[(i * 5) % 12],
      BIRTHDATE: `${String(day).padStart(2, '0')}/${String(mon).padStart(2, '0')}/${yr}`,
      SEX: ['Male', 'Female', 'Unknown'][i % 3 === 2 && i % 9 === 8 ? 2 : i % 2],
      EMAIL_ADDR: `${FN[i % 12].toLowerCase()}.${i}@brightline.example`,
      HIRE_DT: `20${10 + (i % 14)}-0${(i % 9) + 1}-1${i % 9}`,
      DEPTID: DEPTS[i % 6][0], JOBCODE: JOBS[i % 5][0], LOCATION: LOCS[i % 4][0],
      MGR_ID: i < 4 ? '' : `E${1001 + (i % 4)}`,
      NATIONAL_ID: `${100 + i}-${10 + (i % 80)}-${String(1000 + i * 37).slice(-4)}`
    });
  }
  // Known defects
  emp[10].EMPLID = emp[9].EMPLID; emp[21].EMPLID = emp[20].EMPLID; emp[31].EMPLID = emp[30].EMPLID; // 3 duplicate IDs
  for (const i of [5, 17, 29, 41, 53, 65, 77]) emp[i].JOBCODE = 'J-998';                         // 7 rows unknown job
  for (const i of [6, 18, 30, 42]) emp[i].JOBCODE = 'J-999';                                     // 4 rows unknown job
  for (const i of [12, 24, 36]) emp[i].LAST_NM = '';                                              // 3 blank last names
  emp[3].EMAIL_ADDR = ' Aisha.Khan@Brightline.example'; emp[15].EMAIL_ADDR = 'mlee@'; emp[27].EMAIL_ADDR = 'P.Nair@brightline.example ';
  emp[8].FIRST_NM = 'Ana|Maria';                                                                   // HDL delimiter inside a value
  const cols = Object.keys(emp[0]);
  const csvCell = v => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  writeFileSync(join(dir, 'employees.csv'), [cols.join(','), ...emp.map(e => cols.map(c => csvCell(e[c])).join(','))].join('\r\n'));

  // Excel with a title row above the header, real dates, one job with an unknown grade.
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('JOBS');
  ws.addRow(['Brightline job catalog (export 2026-11-30)']);
  ws.addRow(['JOBCODE', 'DESCR', 'GRADE', 'EFFDT']);
  JOBS.forEach(j => ws.addRow([...j, new Date(Date.UTC(2020, 0, 1))]));
  wb.addWorksheet('Notes').addRow(['internal']);
  await wb.xlsx.writeFile(join(dir, 'job_codes.xlsx'));

  // Fixed width grades.
  const fw = (s, w) => String(s).padEnd(w);
  writeFileSync(join(dir, 'grades.txt'), [fw('GRADE_CD', 10) + fw('GRADE_NM', 20) + 'EFF_DT', ...GRADES.map(g => fw(g[0], 10) + fw(g[1], 20) + g[2])].join('\n'));

  // Nested JSON departments.
  writeFileSync(join(dir, 'departments.json'), JSON.stringify({ exportedAt: '2026-11-30', departments: DEPTS.map(d => ({ deptId: d[0], name: d[1], parentDept: d[2] || null, location: d[3] })) }, null, 2));

  // XML locations with an attribute.
  writeFileSync(join(dir, 'locations.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<Locations source="legacy">\n${LOCS.map(l => `  <Location status="A"><LocCode>${l[0]}</LocCode><Address>${l[1]}</Address><City>${l[2]}</City><Country>${l[3]}</Country><Postal>${l[4]}</Postal></Location>`).join('\n')}\n</Locations>\n`);

  // Semicolon CSV with decimal amounts, blank currencies and rows for unknown employees.
  const comp = ['EMPLID;EFFDT;ANNUAL_RT;CURRENCY;REASON'];
  emp.forEach((e, i) => { for (let k = 0; k < 3; k++) comp.push(`${e.EMPLID};202${k + 1}-04-01;${(40000 + i * 250 + k * 1500).toFixed(2)};${i % 25 === 0 ? '' : 'USD'};${k ? 'MERIT' : 'HIRE'}`); });
  comp.push('E0901;2014-01-01;30000.00;USD;HIRE', 'E0902;2014-07-01;31000.00;USD;HIRE');
  writeFileSync(join(dir, 'comp_history.csv'), comp.join('\n'));

  // Bank details (latin1 encoded, with an accented name), IBAN-like accounts, split percentages.
  const bank = ['EMPLID,SEQ,BANK,IBAN,PCT,HOLDER'];
  emp.forEach((e, i) => bank.push(`${e.EMPLID},1,First Bank,US${String(10 + (i % 89))}FBNK${String(100000000000 + i * 7919).slice(0, 12)},${i % 10 === 0 ? 70 : 100},${i === 1 ? 'José Lopez' : e.FIRST_NM + ' ' + e.LAST_NM}`));
  writeFileSync(join(dir, 'bank_details.csv'), Buffer.from(bank.join('\n'), 'latin1'));

  writeFileSync(join(dir, 'readme.pdf'), '%PDF-1.4 not a data file');
  return dir;
}
