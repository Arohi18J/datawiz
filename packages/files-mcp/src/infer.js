// Cross-file inference: key relationships (value containment + name similarity) and Oracle HCM object suggestions.
// Heuristics give candidates with evidence; the agent (LLM) confirms or corrects them with the user.

const tokens = s => String(s).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const STRIP = new Set(['id', 'cd', 'code', 'no', 'num', 'nbr', 'key', 'ref']);
const ALIAS = { emp: 'employee', empl: 'employee', emplid: 'employee', person: 'employee', worker: 'employee', mgr: 'manager', dept: 'department',
  org: 'department', loc: 'location', jobcode: 'job', grd: 'grade', grade: 'grade', deptid: 'department', loccode: 'location', locationcode: 'location' };
const core = s => tokens(s).map(t => ALIAS[t] || t).filter(t => !STRIP.has(t));

export function nameSimilarity(a, b) {
  const x = new Set(core(a)), y = new Set(core(b));
  if (!x.size || !y.size) return String(a).toLowerCase() === String(b).toLowerCase() ? 1 : 0;
  const inter = [...x].filter(t => y.has(t)).length;
  return inter / Math.min(x.size, y.size);
}

const HIER = /mgr|manager|supervisor|parent|report/i;
const idLike = p => ['integer', 'text'].includes(p.inferred_type) && !p.pii_class && p.max_length <= 40;

/**
 * files: [{ path, profiles, sets, rowCount }]. Returns relationships from a referencing column to a key column.
 * A pair qualifies when most referencing values exist in the key column, and either the names agree or containment is near total.
 */
export function inferRelationships(files, { minContainment = 0.6 } = {}) {
  const keys = [];
  for (const f of files) for (const p of f.profiles)
    if ((p.is_key || p.key_with_duplicates) && idLike(p) && p.distinct_count > 1) keys.push({ f, p, set: f.sets[p.name] });
  const out = [];
  for (const f of files) for (const p of f.profiles) {
    if (!idLike(p) || p.distinct_count < (HIER.test(p.name) ? 1 : 2)) continue;
    const set = f.sets[p.name];
    let best = null;
    for (const k of keys) {
      if (k.f === f && k.p.name === p.name) continue;
      if (k.f !== f && p.is_key && k.p.distinct_count < p.distinct_count * 0.5) continue; // a key column rarely references a much smaller set
      let hit = 0, refs = 0;
      for (const [v, c] of set) { refs += c; if (k.set.has(v)) hit += c; }
      const containment = refs ? hit / refs : 0;
      const sim = nameSimilarity(p.name, k.p.name);
      const self = k.f === f;
      if (containment < minContainment) continue;
      if (!(sim >= 0.5 || containment >= 0.95 && !self) && !(self && containment >= 0.9 && sim >= 0)) continue;
      if (self && sim < 0.5 && !HIER.test(p.name)) continue;
      // Hierarchy columns (manager, parent) point back into their own file; otherwise ties go to the
      // richer master file (more columns), e.g. employees.csv over bank_details.csv for EMPLID.
      const hier = self && HIER.test(p.name) ? 0.15 : 0;
      const score = containment * 0.7 + sim * 0.3 + hier + 0.001 * Math.min(k.f.profiles.length, 50);
      if (!best || score > best.score) {
        const missing = [...set.keys()].filter(v => !k.set.has(v));
        best = { score, from: { path: f.path, column: p.name }, to: { path: k.f.path, column: k.p.name },
          match_pct: +(100 * containment).toFixed(1), name_similarity: +sim.toFixed(2),
          cardinality: p.is_key ? '1:1' : self ? 'N:1 (self)' : 'N:1',
          unmatched_rows: refs - hit, unmatched_values: missing.slice(0, 5), unmatched_distinct: missing.length };
      }
    }
    if (best && !(best.from.path === best.to.path && best.from.column === best.to.column)) out.push(best);
  }
  // Drop the reverse direction of 1:1 duplicates, keep the stronger one.
  const seen = new Set();
  return out.sort((a, b) => b.score - a.score).filter(r => {
    const k = [r.from.path + r.from.column, r.to.path + r.to.column].sort().join('~');
    if (seen.has(k)) return false; seen.add(k); return true;
  }).map(({ score, ...r }) => ({ ...r, confidence: Math.min(99, Math.round(score * 100)) }));
}

// Oracle HCM business objects: signature tokens (weight) and load wave. Extend per release in the HDL catalog (P3).
const STRUCTURES = new Set(['Location', 'Grade', 'Job', 'JobFamily', 'Department', 'Position']);
export const OBJECTS = {
  Location: { wave: 1, sig: { location: 2, address: 2, city: 2, country: 2, postal: 2, zip: 2, state: 1, town: 1 } },
  Grade: { wave: 1, sig: { grade: 3, step: 1, ceiling: 1, name: 0.5 } },
  Job: { wave: 2, sig: { job: 3, descr: 1, title: 1, family: 1, grade: 0.5, function: 1 } },
  Department: { wave: 2, sig: { department: 3, parent: 2, org: 1, cost: 1, center: 1, name: 0.5 } },
  Position: { wave: 2, sig: { position: 3, posn: 2, headcount: 2, head: 1, fte: 1, hiring: 2, regular: 1, temporary: 1, probation: 1 } },
  Worker: { wave: 3, sig: { first: 2, last: 2, birth: 2, hire: 2, sex: 1, gender: 1, email: 1, national: 1, ssn: 1, manager: 1, employee: 1, marital: 1 } },
  Salary: { wave: 4, sig: { salary: 3, annual: 2, rt: 1, rate: 1, amount: 1, currency: 2, reason: 1, comp: 2 } },
  // How pay is split across accounts: percentages, amounts, priority. Bank details alone are a bank account, not this.
  PersonalPaymentMethod: { wave: 4, sig: { bank: 3, iban: 3, account: 2, routing: 2, pct: 2, percent: 2, payment: 2 }, needs: ['pct', 'percent', 'percentage', 'amount', 'priority', 'payment', 'assignment', 'split', 'distribution'] },
  ElementEntry: { wave: 5, sig: { element: 3, entry: 2, earning: 2, deduction: 2, erncd: 2, dedcd: 2, ldg: 2, allowance: 1 } },
  PersonAbsenceEntry: { wave: 5, sig: { absence: 3, leave: 2, start: 0.5, end: 0.5 } },
  PersonAccrualDetail: { wave: 5, sig: { accrual: 4, plan: 2, balance: 1, proc: 1, adjustment: 1 } },
  JobFamily: { wave: 1, sig: { family: 3, job: 1, function: 1 } },
  PersonAddress: { wave: 3, sig: { address: 3, addr: 2, street: 2, employee: 2, home: 1, city: 0.5, postal: 0.5, zip: 0.5 } },
  PersonPhone: { wave: 3, sig: { phone: 3, mobile: 2, telephone: 2, employee: 1 } },
  // A side sheet of national IDs (PAN, SSN, SIN...) for workers listed in another sheet.
  PersonNationalIdentifier: { wave: 3, sig: { national: 4, identifier: 3, nid: 3, ssn: 2, pan: 2, aadhaar: 2, legislation: 1 }, not: ['phone', 'address', 'salary', 'bank', 'firstname', 'lastname'] },
  Contact: { wave: 4, sig: { dependent: 3, contact: 3, relationship: 2, emergency: 2, spouse: 1, beneficiary: 1 } },
  ExternalBankAccount: { wave: 4, sig: { bank: 3, account: 2, branch: 2, iban: 2, routing: 1, ifsc: 1, employee: 1 }, needs: ['account', 'iban'] },
  // Bank and branch master data: no people and no accounts in them.
  Bank: { wave: 1, sig: { bank: 4, country: 1, number: 1 }, not: ['branch', 'account', 'iban', 'swift', 'bic', 'employee'] },
  BankBranch: { wave: 2, sig: { branch: 4, bank: 2, swift: 2, bic: 2, ifsc: 1, sort: 1 }, not: ['account', 'iban', 'employee'] }
};
// Words that say nothing about the object when they appear in a workbook's or sheet's name.
const NOISE = new Set(['template', 'templates', 'dm', 'data', 'migration', 'load', 'hdl', 'file', 'upload', 'master', 'sheet', 'tab', 'v1', 'v2', 'final', 'draft', 'copy', 'new', 'old', 'igt']);
const GENERIC_SHEET = /^(sheet\s*\d*|data|export|report|page\s*\d*|table\s*\d*)$/i;

// Signature for an object built from an Oracle template: the words of its name weigh most, then its distinctive attribute words.
const COMMON = new Set(['date', 'name', 'effective', 'start', 'end', 'number', 'flag', 'type', 'source', 'system', 'owner', 'value', 'status', 'legislative', 'data', 'group', 'set', 'from', 'to']);
export function templateSignature(name, attributes) {
  const sig = {};
  for (const t of core(name)) if (!COMMON.has(t)) sig[t] = 3;
  const counts = new Map();
  for (const a of attributes) for (const t of core(a.replace(/\(.*\)$/, ''))) if (!COMMON.has(t) && t.length > 2 && !sig[t]) counts.set(t, (counts.get(t) || 0) + 1);
  for (const [t] of [...counts].sort((x, y) => y[1] - x[1]).slice(0, 12)) sig[t] = 1;
  return sig;
}

/** Signatures for catalog objects without a hand-tuned one: from the object's name, attribute names and their aliases. */
export function catalogSignatures(objects) {
  const out = {};
  for (const [name, o] of Object.entries(objects || {})) {
    if (OBJECTS[name]) continue;
    const attrs = (o.attributes || []).flatMap(a => [a.path.split('.').pop(), ...(a.aliases || [])]);
    out[name] = { wave: o.wave ?? 5, sig: templateSignature(name, attrs) };
  }
  return out;
}

/** extra: { [object]: { wave, sig } } for the project's template objects. */
export function suggestObjects(file, extra = {}, catalogSigs = {}) {
  // A sheet split from a workbook is named "<workbook> - <sheet>": the sheet's own name says what it holds; the workbook's
  // name ("Payment Method Bank Template") covers every sheet in it, so it counts only when the sheet name is generic.
  const base = String(file.path).split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
  const split = base.match(/^(.+?) - (.+)$/);
  const sheet = split && !GENERIC_SHEET.test(split[2].trim()) ? split[2] : null;
  const nameToks = core(sheet ?? base).filter(t => !NOISE.has(t));
  // A note in brackets after a column name ("Bank Name (same has to be used for branch & account tabs)") is not the column.
  const toks = [...file.profiles.flatMap(p => core(String(p.name).replace(/\s*[(\[].*$/, '') || p.name)), ...nameToks];
  // ADDRESS1 and addresses count as address.
  const variants = t => [t, t.replace(/\d+$/, ''), t.replace(/(?<=[a-z]{3})(es|s)$/, '')];
  const bag = new Set(toks.flatMap(variants));
  const named = new Set(nameToks.flatMap(variants)), squashed = nameToks.join('');
  // Every catalog object takes part, not only those with a hand-tuned signature.
  const all = { ...catalogSigs, ...OBJECTS, ...extra };
  const scored = Object.entries(all).map(([name, o]) => {
    // Out of at most 8 points: a long word list helps files that have those columns without penalising files that do not.
    const total = Math.min(8, Object.values(o.sig).reduce((a, b) => a + b, 0)) || 1;
    const hit = Object.entries(o.sig).filter(([t]) => bag.has(t));
    let score = hit.reduce((a, [, w]) => a + w, 0) / total;
    // A file keyed by employee is about people: work structures (locations, jobs...) are unlikely.
    if (STRUCTURES.has(name) && bag.has('employee')) score *= 0.5;
    // Words that rule the object out (a bank sheet with branches is a branch list), and words it cannot do without.
    if (o.not?.some(t => bag.has(t))) score *= 0.35;
    if (o.needs && !o.needs.some(t => bag.has(t))) score *= 0.45;
    // The sheet (or file) is named after the object: "Bank", "BankBranch", "Emp BankAccount" for ExternalBankAccount.
    const words = tokens(name).filter(t => !['external', 'personal', 'person'].includes(t));
    const objName = tokens(name).join('');
    if (squashed === objName || squashed === words.join('')) score += 0.6;
    else if (words.length && words.every(w => named.has(w)) && (words.length > 1 || nameToks.length === 1)) score += 0.35;
    return { object_name: name, load_wave: o.wave, score, matched: hit.map(([t]) => t) };
  }).filter(s => s.score > 0).sort((a, b) => b.score - a.score);
  // The runners-up sit clearly below the best match, by how far behind they are.
  const top = scored[0], topConf = top ? Math.min(99, Math.round(35 + 120 * top.score)) : 0;
  return scored.slice(0, 3).map((s, i) => ({ ...s, confidence: i === 0 ? topConf : Math.max(5, Math.min(Math.round(35 + 120 * s.score), topConf - 8 - Math.round(60 * (top.score - s.score)))), score: undefined }));
}
