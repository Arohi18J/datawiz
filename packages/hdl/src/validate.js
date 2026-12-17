// Pre-verification: can every record become valid HDL? Produces findings with a recommended fix each.
// Deterministic; the LLM only rewords or explains. Fix specs are applied by fixes.js after a person approves.
import { createHash } from 'node:crypto';
import { mapFile } from './mapper.js';
import { parseDate, dateKey, formatFromProfile, parseNumber, parseQuantity, formatDate, EMAIL } from './values.js';

const SEV_ORDER = { error: 0, warning: 1, info: 2 };
const plural = (n, w) => `${n.toLocaleString('en-US')} ${w}${n === 1 ? '' : 's'}`;
// Plain words for an attribute and an object, for messages people read ("legal employer", not WorkRelationship.LegalEmployerName).
const WORDS = { LegalEmployerName: 'legal employer', BusinessUnitShortCode: 'business unit', BusinessUnitName: 'business unit', PersonNumber: 'person number',
  LegislationCode: 'legislation (country) code', NationalIdentifierNumber: 'national ID number', NationalIdentifierType: 'national ID type', DateStart: 'start date',
  EffectiveStartDate: 'start date', LocationCode: 'location', JobCode: 'job', GradeCode: 'grade', DepartmentName: 'department', SetCode: 'reference data set',
  AssignmentStatusTypeCode: 'assignment status', PersonTypeCode: 'person type', SystemPersonType: 'system person type', ActionCode: 'action', ReasonCode: 'reason',
  CountryCode: 'country code', CurrencyCode: 'currency', BankName: 'bank name', BankBranchName: 'branch name', AccountNumber: 'account number' };
export const wordsFor = path => { const n = String(path ?? '').split('.').pop(); return WORDS[n] ?? n.replace(/\((\w+)\)$/, ' $1').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase(); };
const nounFor = (catalog, name) => catalog.objects[name]?.label ?? String(name).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
const an = w => (/^[aeiou]/i.test(w) ? `an ${w}` : `a ${w}`);
const listRecs = rows => `${rows.slice(0, 5).map(i => i + 1).join(', ')}${rows.length > 5 ? ` and ${rows.length - 5} more` : ''}`;

function similar(a, b) { // normalised edit similarity 0..1
  a = String(a).toLowerCase(); b = String(b).toLowerCase();
  const m = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) m[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return 1 - m[a.length][b.length] / Math.max(a.length, b.length, 1);
}

/**
 * files: [{ path, object, table: { columns, rows, encoding }, profiles }]
 * context: { targetEnvironment: 'test'|'dev'|'production', referenceData: { 'Job.JobCode': [...] }, mask: (value, piiClass) => string }
 * Returns { issues, mappings: { [path]: { object, mappings, missing } } }
 */
/** Which of Oracle's reference lists a field's values must come from (read on the pod, D-065). */
export const INSTANCE_KIND = [[/(^|\.)BusinessUnitName$/, 'business_unit'], [/(^|\.)(LegalEmployerName|Employer)$/, 'legal_employer'], [/(^|\.)JobCode$/, 'job'],
  [/(^|\.)LocationCode$/, 'location'], [/(^|\.)DepartmentName$/, 'department'], [/(^|\.)(Entry)?GradeCode$/, 'grade'], [/SetCode$/, 'set']];
export const instanceKind = path => INSTANCE_KIND.find(([rx]) => rx.test(path || ''))?.[1] ?? null;

export function validate(catalog, files, context = {}) {
  // Stable identity of a finding across re-validations (fixed copies keep the source file's base name).
  const fileBase = path => path.replace(/^work\/[^/]+\/fixed\//, '').replace(/\.[^./]+$/, '');
  const env = context.targetEnvironment || 'test';
  const maskFn = context.mask || ((v, cls) => (cls ? '***' : v));
  const issues = [];
  const plan = {};
  const byPath = {}, ofObject = {};
  // Per referenced object: the first date any record here uses each of its keys (a job must exist on the hire date).
  const needBy = {};

  // 1. Provisional mapping per file; several files may feed one object.
  for (const f of files) {
    // The column matches people approved, when there are any for this file (a run sent back from a later step); else a first guess.
    const saved = (context.mappings || []).filter(x => x.object_name === f.object && fileBase(x.source_path || '') === fileBase(f.path));
    const m = saved.length ? { mappings: saved.map(x => ({ source_field: x.source_field, target_attribute: x.target_attribute, transform_spec: x.transform_spec })), missing: [] } : mapFile(catalog, f.object, f.profiles);
    const col = Object.fromEntries(m.mappings.filter(x => !x.source_field.startsWith('(')).map(x => [x.target_attribute, x.source_field]));
    plan[f.path] = { object: f.object, ...m };
    byPath[f.path] = { ...f, col, prof: Object.fromEntries(f.profiles.map(p => [p.name, p])) };
    (ofObject[f.object] ||= []).push(byPath[f.path]);
  }
  // A required value worked out from another file (the legislation from the Location file, a start date from the worker)
  // has no source when that file is not in this load: ask for it now rather than refuse every record later.
  const NEEDS = { legislation_from_location: 'Location', person_start: 'Worker', person_legislation: 'Worker' };
  const inLoad = new Set(files.map(f => f.object));
  for (const p of Object.values(plan)) for (const m of p.mappings.filter(x => x.transform_spec?.type === 'derive')) {
    const need = NEEDS[String(m.transform_spec.fn).split(':')[0]], a = catalog.attribute(p.object, m.target_attribute);
    if (!need || inLoad.has(need) || !a?.required) continue;
    p.missing.push(m.target_attribute); (p.missingFrom ||= {})[m.target_attribute] = need;
    p.mappings = p.mappings.filter(x => x !== m);
  }
  const keySet = (object, attrPath) => {
    const ref = context.referenceData?.[attrPath];
    const srcs = (ofObject[object] || []).filter(f => f.col[attrPath]);
    if (!srcs.length && !ref) return null;
    const s = new Set(ref || []);
    for (const f of srcs) for (const r of f.table.rows) if (r[f.col[attrPath]] != null) s.add(String(r[f.col[attrPath]]).trim());
    return s;
  };

  const add = (f, i) => {
    const F = byPath[f.path], obj = catalog.object(f.object);
    const prof = i.column ? F.prof[i.column] : null;
    const keyCol = F.col[obj.key?.[0]] || F.col[obj.parent?.via] || f.table.columns[0];
    const keyProf = F.prof[keyCol];
    // Which Oracle attribute the finding is about (for offering the values Oracle has).
    if (!i.attribute) i.attribute = i.needs_value ?? (i.column ? Object.entries(F.col).find(([, c]) => c === i.column)?.[0] : null) ?? null;
    i.sample = (i.rows || []).slice(0, 5).map(ix => ({ record: ix + 1, key: maskFn(f.table.rows[ix]?.[keyCol] ?? null, keyProf?.pii_class), value: i.column ? maskFn(f.table.rows[ix]?.[i.column] ?? null, prof?.pii_class) : undefined }));
    i.affected_rows = i.affected_rows ?? (i.rows ? i.rows.length : f.table.rows.length);
    // Record numbers (not values) of the affected records, so a person can exclude or edit exactly those.
    if (i.rows) { i.records = i.rows.slice(0, 1000).map(ix => ix + 1); if (i.rows.length > 1000) i.records_truncated = true; }
    delete i.rows;
    i.fingerprint = [f.object, fileBase(f.path), i.rule_id, i.column || i.needs_value || ''].join('|');
    issues.push({ object_name: f.object, file_path: f.path, wave: obj.wave, ...i });
  };

  for (const f of files) {
    const obj = catalog.object(f.object), { col, prof } = byPath[f.path], rows = f.table.rows;
    const show = (v, c) => maskFn(v, prof[c]?.pii_class); // values quoted in finding text follow the same masking as samples
    const idx = pred => rows.reduce((a, r, i) => (pred(r) ? (a.push(i), a) : a), []);

    if (f.table.encoding && !/^(utf-?8|n\/a)/i.test(f.table.encoding))
      add(f, { rule_id: 'ENCODING', severity: 'warning', title: 'File is not UTF-8', detail: `Read as ${f.table.encoding}. HDL files must be UTF-8.`,
        recommendation: 'Re-encode to UTF-8 when writing the HDL file (accented names are kept).', auto_fixable: true, fix: { type: 'reencode' }, affected_rows: rows.length });

    if (obj.verified === false)
      add(f, { rule_id: 'LAYOUT_UNVERIFIED', severity: 'info', title: `${obj.file} layout not yet proven on an Oracle pod`,
        detail: `DataWiz writes ${f.object} with Oracle's documented HDL attribute names, but this layout has not been loaded into a pod yet.`,
        recommendation: 'Load to a TEST instance first and check the results before loading production.', auto_fixable: false, affected_rows: rows.length });

    for (const a of plan[f.path].missing) {
      const w = wordsFor(a), noun = nounFor(catalog, f.object), from = plan[f.path].missingFrom?.[a];
      const ra = obj.attributes.find(x => x.path === a), known = ra?.ref ? keySet(ra.ref.object, ra.ref.attribute) : null;
      add(f, { rule_id: 'REQUIRED_MISSING', severity: 'error', column: null, title: `${w[0].toUpperCase() + w.slice(1)} is missing for all ${plural(rows.length, 'record')}`,
        detail: from ? `Oracle needs ${an(w)} for every ${noun}. DataWiz normally takes it from the ${from} file, but that file is not in this load, so Oracle would refuse all ${plural(rows.length, 'record')}.`
          : `Oracle can't load ${an(noun)} without ${an(w)} (${a.split('.').pop()} in ${obj.file}), and no column in this file holds it, so Oracle would refuse all ${plural(rows.length, 'record')}.`,
        recommendation: `Choose the ${w} for all of them below${from ? `, or add the ${from} file to this load` : ''}. If one column of your file holds it, map that column at the Match columns step instead.`,
        auto_fixable: false, needs_value: a, affected_rows: rows.length,
        ...(known?.size ? { options: [...known].sort().slice(0, 200), options_from: 'load', options_kind: ra.ref.object } : {}) });
    }

    const trimCols = [];
    for (const attr of obj.attributes) {
      const c = col[attr.path]; if (!c) continue;
      const p = prof[c];
      const val = r => (r[c] == null ? null : String(r[c]));
      if (p?.hints?.some(h => /leading or trailing spaces/.test(h)) && attr.type !== 'email') trimCols.push(c);

      // Required values blank.
      if (attr.required) {
        const b = idx(r => val(r) == null);
        // A lookup column that uses a single code everywhere else can default its blanks to that code.
        const codes = attr.type === 'lookup' ? [...new Set(rows.map(val).filter(v => v != null).map(v => catalog.lookupCode(attr.lookup, v)))] : [];
        const one = codes.length === 1 && codes[0] != null ? codes[0] : null;
        const w = wordsFor(attr.path), known = attr.ref ? keySet(attr.ref.object, attr.ref.attribute) : null;
        if (b.length) add(f, { rule_id: 'REQUIRED_BLANK', severity: 'error', column: c, rows: b, title: `${w[0].toUpperCase() + w.slice(1)} is empty in ${plural(b.length, 'record')}`,
          detail: `Oracle needs ${an(w)} for every ${nounFor(catalog, f.object)}, and record${b.length === 1 ? '' : 's'} ${listRecs(b)} ${b.length === 1 ? 'has' : 'have'} nothing in column "${c}", so Oracle would refuse ${b.length === 1 ? 'it' : 'them'}.`,
          recommendation: one ? `Fill them with ${one}, the value every other record uses.`
            : known?.size ? `Choose the ${w} for ${b.length === 1 ? 'it' : 'them'} from the ${plural(known.size, attr.ref.object.toLowerCase())} in this load, edit them one by one, or leave ${b.length === 1 ? 'it' : 'them'} out of this load.`
            : `Choose a value to fill ${b.length === 1 ? 'it' : 'them'} with, edit them one by one, or leave ${b.length === 1 ? 'it' : 'them'} out of this load.`,
          auto_fixable: !!one, ...(one ? { fix: { type: 'fill_blank', column: c, value: one } } : {}),
          ...(known?.size && !one ? { options: [...known].sort().slice(0, 200), options_from: 'load', options_kind: attr.ref.object } : {}) });
      }

      // Duplicate keys.
      // With history mapped (one row per change date), repeats of the key are expected; the unique rule checks key + date.
      if ((obj.key?.includes(attr.path) || obj.key?.includes(attr.path.split('.').pop())) && !(obj.history && col[obj.history.date])) {
        const seen = new Map(); rows.forEach((r, i) => { const v = val(r)?.trim(); if (v) seen.set(v, [...(seen.get(v) || []), i]); });
        const d = [...seen.values()].filter(l => l.length > 1);
        if (d.length) add(f, { rule_id: 'DUPLICATE_KEY', severity: 'error', column: c, rows: d.flat(), title: `Duplicate ${attr.path.split('.').pop()} values`,
          detail: `${plural(d.length, 'value')} appear more than once (${plural(d.flat().length, 'record')}). Oracle needs one record per key.`,
          recommendation: 'Decide per key: keep one record (usually the latest), merge them, or give the second record a new key.', auto_fixable: false });
      }

      // Lookups.
      if (attr.type === 'lookup' && catalog.lookups[attr.lookup]) {
        const distinct = [...new Set(rows.map(val).filter(v => v != null).map(v => v.trim()))];
        const map = {}, unknown = [];
        for (const v of distinct) { const code = catalog.lookupCode(attr.lookup, v); if (code == null) unknown.push(v); else if (code !== v) map[v] = code; }
        // An optional attribute can be left blank where no code fits; a required one needs a person's choice.
        const blankable = !attr.required;
        if (blankable) for (const u of unknown) map[u] = null;
        const bad = idx(r => { const v = val(r)?.trim(); return v != null && (unknown.includes(v) || Object.hasOwn(map, v)); });
        if (bad.length) {
          const mapTxt = Object.entries(map).filter(([, v]) => v != null).map(([k, v]) => `${show(k, c)} → ${v}`).join(', ');
          const lw = wordsFor(attr.path), lm = catalog.lookups[attr.lookup].meanings || {};
          add(f, { rule_id: 'LOOKUP_VALUE', severity: 'error', column: c, rows: bad, title: `${lw[0].toUpperCase() + lw.slice(1)} needs Oracle's code, not the description`,
            detail: `Column "${c}" holds ${distinct.slice(0, 8).map(v => show(v, c)).join(', ')}${distinct.length > 8 ? '…' : ''}. Oracle accepts only its own codes here (lookup ${attr.lookup}${Object.keys(lm).length ? `: ${Object.entries(lm).slice(0, 6).map(([k, m]) => `${k} = ${m}`).join(', ')}` : ''}), so it would refuse ${plural(bad.length, 'record')}.`,
            recommendation: unknown.length
              ? `${mapTxt ? `Map ${mapTxt}. ` : ''}No code matches ${unknown.map(v => show(v, c)).join(', ')}: ${blankable ? 'leave these blank (the field is optional), or choose a code' : 'choose a code for each (the field is required)'}.`
              : `Map ${mapTxt}.`,
            auto_fixable: blankable || unknown.length === 0, fix: { type: 'value_map', column: c, map }, unknown_values: unknown.map(v => show(v, c)) });
        }
      }

      // Dates.
      if (attr.type === 'date' && p) {
        const fmt = formatFromProfile(p);
        if (p.inferred_type === 'date:slash' && !fmt) {
          add(f, { rule_id: 'DATE_AMBIGUOUS', severity: 'error', column: c, title: `${c}: day and month order unknown`, detail: `${p.date_format}. Evidence: ${JSON.stringify(p.date_evidence)}.`,
            recommendation: 'Confirm whether the column is DD/MM/YYYY or MM/DD/YYYY.', auto_fixable: false, affected_rows: p.non_null });
        } else if (fmt) {
          if (p.date_evidence?.ambiguous) add(f, { rule_id: 'DATE_AMBIGUOUS', severity: 'warning', column: c,
            rows: idx(r => { const m = val(r)?.trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-]\d{4}$/); return m && +m[1] <= 12 && +m[2] <= 12 && m[1] !== m[2]; }),
            title: `${c}: some dates could be read either way`, detail: `${p.date_evidence.ambiguous} dates like 04/05/1988 fit both orders; ${p.date_evidence.day_first || p.date_evidence.month_first} other dates in the column show it is ${fmt}.`,
            recommendation: `Read the whole column as ${fmt} and convert to YYYY/MM/DD.`, auto_fixable: true, fix: { type: 'date_format', column: c, from: fmt } });
          const bad = idx(r => val(r) != null && !parseDate(val(r), fmt));
          if (bad.length) add(f, { rule_id: 'DATE_INVALID', severity: 'error', column: c, rows: bad, title: `${c}: dates that are not real dates`,
            detail: `${plural(bad.length, 'value')} do not parse as ${fmt} or are impossible (for example 31/02).`, recommendation: 'Correct these dates in the source.', auto_fixable: false });
        } else if (!p.inferred_type.startsWith('date')) {
          add(f, { rule_id: 'DATE_INVALID', severity: 'error', column: c, title: `${c} does not look like a date column`, detail: `Mapped to ${attr.path} but profiled as ${p.inferred_type}.`,
            recommendation: 'Check the mapping, or give the date format of this column.', auto_fixable: false, affected_rows: p.non_null });
        }
      }

      // Numbers.
      if ((attr.type === 'number' || attr.type === 'percent')) {
        const bad = idx(r => val(r) != null && (attr.unit_into ? parseQuantity(val(r)) : parseNumber(val(r))) == null);
        if (bad.length) add(f, { rule_id: 'NUMBER_FORMAT', severity: 'error', column: c, rows: bad, title: `${c}: values that are not numbers`,
          detail: `${plural(bad.length, 'value')} cannot be read as numbers.`, recommendation: 'Correct the values in the source.', auto_fixable: false });
      }

      // Emails.
      if (attr.type === 'email') {
        const fixable = idx(r => { const v = val(r); return v != null && v !== v.trim().toLowerCase() && EMAIL.test(v.trim()); });
        const invalid = idx(r => { const v = val(r); return v != null && !EMAIL.test(v.trim()); });
        if (fixable.length || invalid.length) add(f, { rule_id: 'EMAIL_FORMAT', severity: 'warning', column: c, rows: [...fixable, ...invalid],
          title: 'Email addresses need cleaning', detail: `${fixable.length} address${fixable.length === 1 ? ' has' : 'es have'} spaces or capital letters${invalid.length ? `, and ${invalid.length} ${invalid.length === 1 ? 'is' : 'are'} not valid` : ''}.`,
          recommendation: `Trim and lower-case${invalid.length ? `; leave the ${invalid.length} invalid addresses out of PersonEmail (the worker still loads)` : ''}.`, auto_fixable: true, fix: { type: 'email_clean', column: c } });
      }

      // Length.
      if (attr.max && p && p.max_length > attr.max) {
        const long = idx(r => val(r) != null && val(r).length > attr.max);
        add(f, { rule_id: 'MAX_LENGTH', severity: 'error', column: c, rows: long, title: `${c} longer than ${attr.max} characters`,
          detail: `${attr.path} allows ${attr.max} characters.`, recommendation: attr.type === 'key' ? 'Shorten these keys in the source; truncating could make two keys the same.' : `Shorten the values, or truncate to ${attr.max} characters.`,
          auto_fixable: attr.type !== 'key', ...(attr.type !== 'key' ? { fix: { type: 'truncate', column: c, max: attr.max } } : {}) });
      }

      // Values that must already be in the Oracle instance (business units, departments, jobs, locations, grades, sets):
      // checked against the lists read from the pod, so a wrong one is fixed here and not refused by Oracle later.
      const kind = instanceKind(attr.path), inst = kind && context.instanceValues?.[kind];
      let checkedOnPod = false;
      if (inst?.length) {
        checkedOnPod = true;
        const have = new Set(inst.map(v => String(v).trim()));
        const fromLoad = attr.ref && (ofObject[attr.ref.object] || []).length ? keySet(attr.ref.object, attr.ref.attribute) : null; // created by this load
        const miss = idx(r => val(r) != null && !have.has(val(r).trim()) && !fromLoad?.has(val(r).trim()));
        if (miss.length) {
          const missing = [...new Set(miss.map(i => val(rows[i]).trim()))];
          // Names of more than one word count as close only when they share a word that tells them apart ("IGT"), not "Private Limited".
          const GENERIC = /^(private|pvt|limited|ltd|inc|llc|llp|plc|gmbh|ag|sa|co|company|corp|corporation|the|of|and|group|services?|solutions?|india|holdings?|international|bu|business|unit)$/i;
          const sig = v => String(v).toLowerCase().split(/[^a-z0-9]+/).filter(w => w && !GENERIC.test(w));
          const shares = (v, t) => { const a = sig(v), b = new Set(sig(t)); return a.length < 2 && String(v).trim().split(/\s+/).length < 2 ? true : a.some(w => b.has(w)); };
          const closest = v => [...have].filter(t => shares(v, t)).map(t => [t, similar(v, t) + (sig(v).some(w => sig(t).includes(w)) ? 0.3 : 0)]).sort((x, y) => y[1] - x[1])[0];
          const sugg = missing.slice(0, 5).map(v => { const b = closest(v); return b && b[1] >= 0.5 ? `${v} → ${b[0]}` : null; }).filter(Boolean);
          const what = { business_unit: 'business units', legal_employer: 'legal employers', job: 'jobs', location: 'locations', department: 'departments', grade: 'grades', set: 'reference data sets' }[kind];
          const w = wordsFor(attr.path);
          add(f, { rule_id: 'NOT_IN_ORACLE', severity: 'error', column: c, rows: miss, title: `${w[0].toUpperCase() + w.slice(1)} ${missing.length === 1 ? `"${missing[0]}" doesn't` : `${missing.length} values don't`} exist in your Oracle instance`,
            detail: `${missing.slice(0, 6).map(v => `"${v}"`).join(', ')}${missing.length > 6 ? '…' : ''} (${plural(miss.length, 'record')}, column "${c}") ${missing.length === 1 ? 'is' : 'are'} not among the ${inst.length} ${what} your Oracle instance has, so Oracle would refuse ${miss.length === 1 ? 'it' : 'them'}. Oracle only accepts ${an(w)} that already exists there, spelled exactly the same.`,
            recommendation: sugg.length ? `Replace ${missing.length === 1 ? 'it' : 'them'} with the right one from your instance. Closest match${sugg.length === 1 ? '' : 'es'}: ${sugg.join(', ')}; check ${sugg.length === 1 ? 'it' : 'them'} before you accept.`
              : `None of your instance's ${what} looks like ${missing.length === 1 ? 'it' : 'these'}. Choose the right one from the list, or, if it is new, create it in Oracle first (or add it to this load) and check again.`,
            auto_fixable: false, missing_values: missing, instance_kind: kind, closest: Object.fromEntries(missing.map(v => [v, closest(v)?.[1] >= 0.5 ? closest(v)[0] : null])) });
        }
      }

      // The value must exist on the record's start date: Oracle refuses a location (job, grade...) that starts later or has ended.
      const datesOf = kind && context.instanceDates?.[kind], startCol = obj.start_date && col[obj.start_date];
      if (datesOf && startCol) {
        const day = d => { const m = d && String(d).match(/^(\d{4})[-/](\d{2})[-/](\d{2})/); return m ? `${m[1]}-${m[2]}-${m[3]}` : null; };
        const late = idx(r => { const v = val(r)?.trim(), d = datesOf[v], on = day(r[startCol]); return !!(d && on && ((d[0] && d[0] > on) || (d[1] && d[1] < on))); });
        if (late.length) {
          const v = val(rows[late[0]]).trim(), d = datesOf[v], on = day(rows[late[0]][startCol]), name = attr.path.split('.').pop();
          add(f, { rule_id: 'NOT_ACTIVE_ON_DATE', severity: 'error', column: c, rows: late,
            title: `${name}: "${v}" does not exist yet on the records' start date`,
            detail: d[0] && d[0] > on ? `${v} starts in Oracle on ${d[0]}, but these records start on ${on}. Oracle refuses a value that has not started yet.` : `${v} ended in Oracle on ${d[1]}, before these records start on ${on}.`,
            recommendation: `Choose a ${name.replace(/(Code|Name)$/, '').toLowerCase()} that exists on ${on}${d[0] && d[0] > on ? `, or start the records on ${d[0]} or later` : ''}.`,
            auto_fixable: false, instance_kind: kind, usable: Object.keys(datesOf).filter(k => (!datesOf[k][0] || datesOf[k][0] <= on) && (!datesOf[k][1] || datesOf[k][1] >= on)).slice(0, 200) });
        }
      }

      // A department outside the Common set works only if the business unit uses that set for departments.
      if (kind === 'department' && context.instanceSets?.department) {
        const so = context.instanceSets.department;
        const odd = idx(r => { const s = so[val(r)?.trim()]; return !!(s && s.length && !s.includes('COMMON')); });
        if (odd.length) {
          const v = val(rows[odd[0]]).trim(), common = Object.keys(so).filter(k => so[k].includes('COMMON')).slice(0, 200);
          add(f, { rule_id: 'WRONG_SET', severity: 'warning', column: c, rows: odd,
            title: `DepartmentName: "${v}" is in set ${so[v].join(' / ')}, not the Common set`,
            detail: `Oracle accepts ${v} only if the records' business unit uses set ${so[v][0]} for departments; otherwise it refuses the record. A department in the Common set works for every business unit.`,
            recommendation: 'Choose a department from the Common set, unless you know the business unit uses this set.',
            auto_fixable: false, instance_kind: kind, usable: common, record_sets: [], set_of: { [v]: so[v] } });
        }
      }

      // The set the record names must be the set the value is in (or the Common set, which every set can use).
      const setsOf = kind && context.instanceSets?.[kind], setAttr = setsOf && attr.path.replace(/Code$/, 'SetCode');
      const sc = setAttr && setAttr !== attr.path ? col[setAttr] : null;
      if (setsOf && (sc || setAttr)) {
        const constSet = !sc ? (plan[f.path].mappings.find(x => x.target_attribute === setAttr && x.transform_spec?.type === 'constant')?.transform_spec.value ?? null) : null;
        const setVal = r => (sc ? (r[sc] == null ? null : String(r[sc]).trim()) : constSet);
        const wrong = idx(r => { const v = val(r)?.trim(), s = setVal(r), in_ = v && setsOf[v]; return !!(in_ && in_.length && s && !in_.includes(s) && !in_.includes('COMMON')); });
        if (wrong.length) {
          const pairs = [...new Set(wrong.map(i => `${val(rows[i]).trim()}\u0001${setVal(rows[i])}`))].map(k => k.split('\u0001'));
          const name = attr.path.split('.').pop(), sname = setAttr.split('.').pop();
          add(f, { rule_id: 'WRONG_SET', severity: 'error', column: c, rows: wrong,
            title: `${name}: ${pairs.length === 1 ? `"${pairs[0][0]}" is` : `${pairs.length} values are`} not in the set these records name`,
            detail: pairs.slice(0, 4).map(([v, s]) => `${v} is in set ${setsOf[v].join(' / ')} in Oracle, but the records say ${sname} ${s}`).join('; ') + '. Oracle refuses a value from another set.',
            recommendation: `Choose a ${name.replace(/Code$/, '').toLowerCase()} from the Common set or from set ${pairs[0][1]}${sc ? `, or change ${sname} to ${setsOf[pairs[0][0]][0]}` : ''}.`,
            auto_fixable: false, instance_kind: kind, set_attribute: setAttr, set_column: sc, set_of: Object.fromEntries(pairs.map(([v]) => [v, setsOf[v]])), record_sets: [...new Set(pairs.map(([, s]) => s))],
            usable: Object.keys(setsOf).filter(v => setsOf[v].includes('COMMON') || pairs.some(([, s]) => setsOf[v].includes(s))).slice(0, 200) });
        }
      }

      // References to other objects (the parent link of child objects is checked as an orphan rule below).
      if (attr.ref && obj.parent?.via !== attr.path && !(checkedOnPod && !(ofObject[attr.ref.object] || []).length)) {
        const target = keySet(attr.ref.object, attr.ref.attribute);
        if (!target) {
          add(f, { rule_id: 'REFERENCE_UNVERIFIED', severity: 'info', column: c, title: `${attr.path} cannot be checked yet`, detail: `${attr.ref.object} is not in this load and no pod reference data was given.`,
            recommendation: `Values must already exist in Oracle as ${attr.ref.attribute}. They are checked against the pod before submission.`, auto_fixable: false, affected_rows: p?.non_null ?? rows.length });
        } else {
          const miss = idx(r => val(r) != null && !target.has(val(r).trim()));
          if (miss.length) {
            const missing = [...new Set(miss.map(i => val(rows[i]).trim()))];
            const sugg = missing.slice(0, 5).map(v => { const best = [...target].map(t => [t, similar(v, t)]).sort((x, y) => y[1] - x[1])[0]; return best && best[1] >= 0.6 ? `${show(v, c)} → ${show(best[0], c)}?` : null; }).filter(Boolean);
            const rw = wordsFor(attr.path), tn = nounFor(catalog, attr.ref.object);
            add(f, { rule_id: 'REFERENCE_MISSING', severity: 'error', column: c, rows: miss, title: `${rw[0].toUpperCase() + rw.slice(1)} ${missing.length === 1 ? `${show(missing[0], c)} is` : `${missing.length} values are`} not ${an(tn)} in this load`,
              detail: `${missing.slice(0, 6).map(v => show(v, c)).join(', ')}${missing.length > 6 ? '…' : ''} (column "${c}", ${plural(miss.length, 'record')}) ${missing.length === 1 ? "isn't" : "aren't"} the ${wordsFor(attr.ref.attribute)} of any ${tn} in this load. Oracle refuses ${miss.length === 1 ? 'it' : 'them'} unless ${missing.length === 1 ? 'that' : 'each'} ${tn} already exists in Oracle.`,
              recommendation: `If ${missing.length === 1 ? 'it already exists' : 'they already exist'} in Oracle, tick "already exist in Oracle". Otherwise choose the right ${tn} from this load${sugg.length ? ` (closest: ${sugg.join(', ')})` : ''}, or add the missing ${tn} records to this load.`,
              auto_fixable: false, missing_values: missing.map(v => show(v, c)), ref_key: attr.ref.attribute, options: [...target].sort().slice(0, 200), options_from: 'load', options_kind: attr.ref.object });
          }
          // Remember when each referenced record is first needed. Only reference data (jobs, locations, grades, departments),
          // never another worker: a hire date is not something DataWiz moves.
          const tobj = catalog.object(attr.ref.object), dc = obj.start_date && col[obj.start_date], dfmt = dc && formatFromProfile(prof[dc]);
          if (dfmt && attr.ref.object !== f.object && /EffectiveStartDate$/.test(tobj.start_date || '')) {
            const need = (needBy[attr.ref.object] ||= { key: attr.ref.attribute, by: new Set(), at: new Map() });
            need.by.add(f.object);
            for (const r of rows) {
              const v = val(r), d = parseDate(r[dc], dfmt); if (v == null || !d) continue;
              const k = String(v).trim(), cur = need.at.get(k); if (!cur || dateKey(d) < dateKey(cur)) need.at.set(k, d);
            }
          }
        }
      }

      // Personal data going to a non-production pod.
      if (attr.pii === 'national_id' && env !== 'production' && rows.some(r => val(r) != null && !/^[X\W]*[0-9A-Za-z]{0,4}$/.test(val(r))))
        add(f, { rule_id: 'PII_NONPROD', severity: 'info', column: c, title: 'National IDs going to a non-production pod', detail: `Target is ${env.toUpperCase()}.`,
          recommendation: 'Mask national IDs (keep the last 4 digits) for test and dev loads.', auto_fixable: true, fix: { type: 'mask', column: c, keep_last: 4 }, affected_rows: p.non_null });
    }

    if (trimCols.length) add(f, { rule_id: 'WHITESPACE', severity: 'warning', column: trimCols.join(', '), title: 'Values with leading or trailing spaces',
      detail: `Columns: ${trimCols.join(', ')}.`, recommendation: 'Trim the spaces.', auto_fixable: true, fix: { type: 'trim', columns: trimCols },
      affected_rows: rows.filter(r => trimCols.some(c => r[c] != null && r[c] !== r[c].trim())).length });

    const pipeCols = f.profiles.filter(p => p.hints?.some(h => /HDL delimiter|line breaks/.test(h)) && Object.values(col).includes(p.name)).map(p => p.name);
    if (pipeCols.length) add(f, { rule_id: 'HDL_DELIMITER', severity: 'info', column: pipeCols.join(', '), title: 'Values contain "|" or line breaks',
      detail: 'HDL uses | as its delimiter.', recommendation: 'These are escaped automatically when the HDL file is written; check the values are intended.', auto_fixable: true, fix: { type: 'none' },
      affected_rows: rows.filter(r => pipeCols.some(c => /[|\r\n]/.test(r[c] ?? ''))).length });

    // Object rules.
    for (const combo of obj.unique || []) {
      const cs = combo.map(a => col[a]); if (cs.some(x => !x)) continue;
      const seen = new Map();
      rows.forEach((r, i) => { if (cs.some(c => r[c] == null)) return; const k = cs.map(c => String(r[c]).trim()).join('\u0001'); seen.set(k, [...(seen.get(k) || []), i]); });
      const d = [...seen.values()].filter(l => l.length > 1);
      if (d.length) add(f, { rule_id: 'DUPLICATE_KEY', severity: 'error', column: cs.join(', '), rows: d.flat(), title: `More than one record per ${combo.map(a => a.split('.').pop()).join(' and ')}`,
        detail: `${plural(d.length, 'combination')} appear more than once (${plural(d.flat().length, 'record')}).`,
        recommendation: 'Keep one record per combination (usually the latest change), or correct the dates.', auto_fixable: false });
    }

    for (const [a, b, why] of obj.date_order || []) {
      const ca = col[a], cb = col[b]; if (!ca || !cb) continue;
      const fa = formatFromProfile(prof[ca]), fb = formatFromProfile(prof[cb]); if (!fa || !fb) continue;
      const bad = idx(r => { const x = dateKey(parseDate(r[ca], fa)), y = dateKey(parseDate(r[cb], fb)); return x && y && x >= y; });
      if (bad.length) add(f, { rule_id: 'DATE_ORDER', severity: 'error', column: `${ca}, ${cb}`, rows: bad, title: why, detail: `${plural(bad.length, 'record')} break this rule.`,
        recommendation: 'Correct the dates in the source; the agent cannot know which one is wrong.', auto_fixable: false });
    }

    // Records that name another record in this load by several fields together (a branch names its bank by name and
    // country): the combination must exist there. The same bank name in another country is a different bank to Oracle.
    for (const [pName, pObj] of Object.entries(catalog.objects)) {
      const uk = pObj.user_key; // objects Oracle finds by several fields, not by a source key
      if (pName === f.object || !uk || uk.length < 2 || (pObj.wave ?? 9) > (obj.wave ?? 9) || !(ofObject[pName] || []).length) continue;
      const mine = uk.map(u => obj.attributes.find(a => a.path.split('.').pop() === u.split('.').pop())?.path);
      if (mine.some(m => !m || !col[m])) continue;
      const tuple = (get, r) => uk.map((u, i) => String(get(r, i) ?? '').trim().toLowerCase()).join('\u0001');
      const have = new Set(), firstOf = new Map();
      for (const pf of ofObject[pName]) for (const r of pf.table.rows) {
        if (uk.some(u => !pf.col[u])) continue;
        have.add(tuple((x, i) => x[pf.col[uk[i]]], r));
        const k0 = String(r[pf.col[uk[0]]] ?? '').trim().toLowerCase(); if (!firstOf.has(k0)) firstOf.set(k0, uk.map(u => r[pf.col[u]]));
      }
      const bad = idx(r => mine.every(m => r[col[m]] != null) && firstOf.has(String(r[col[mine[0]]]).trim().toLowerCase()) && !have.has(tuple((x, i) => x[col[mine[i]]], r)));
      if (bad.length) {
        const r0 = rows[bad[0]], theirs = firstOf.get(String(r0[col[mine[0]]]).trim().toLowerCase());
        const names = uk.map(u => u.split('.').pop());
        const diff = uk.map((u, i) => [names[i], r0[col[mine[i]]], theirs[i]]).filter(([, x, y]) => String(x ?? '').trim().toLowerCase() !== String(y ?? '').trim().toLowerCase());
        add(f, { rule_id: 'PARENT_MISMATCH', severity: 'error', column: col[mine[0]], rows: bad,
          title: `${f.object} names a ${pName} that is not in your ${pName} file`,
          detail: `${plural(bad.length, 'record')} ${bad.length === 1 ? 'names' : 'name'} ${pName} "${r0[col[mine[0]]]}" with ${diff.map(([n, x]) => `${n} ${x ?? '(blank)'}`).join(' and ')}, but your ${pName} file has it with ${diff.map(([n, , y]) => `${n} ${y ?? '(blank)'}`).join(' and ')}. Oracle finds a ${pName} by ${names.join(' + ')} together, so it would refuse these records.`,
          recommendation: `Make ${diff.map(([n]) => n).join(' and ')} the same in both files: change it here to ${diff.map(([, , y]) => y).join(' / ')}, or correct the ${pName} file.`,
          auto_fixable: false, related_object: pName, expected: Object.fromEntries(diff.map(([n, , y]) => [n, y])) });
      }
    }

    if (obj.parent) {
      const via = col[obj.parent.via];
      // A parent found by a user key (a bank by its name and country) has no single key: use the attribute the link points at.
      const pKeyAttr = catalog.object(obj.parent.object).key?.[0] ?? obj.attributes.find(a => a.path === obj.parent.via)?.ref?.attribute ?? catalog.object(obj.parent.object).unique?.[0]?.[0], pKeys = pKeyAttr ? keySet(obj.parent.object, pKeyAttr) : null;
      if (via && !pKeys) add(f, { rule_id: 'REFERENCE_UNVERIFIED', severity: 'info', column: via, title: `${obj.parent.object} records cannot be checked yet`,
        detail: `${obj.parent.object} is not in this load and no pod reference data was given.`, recommendation: `Each record must belong to a ${obj.parent.object} that already exists in Oracle; this is checked against the pod before submission.`,
        auto_fixable: false, affected_rows: rows.length });
      if (via && pKeys) {
        const orphan = idx(r => r[via] != null && !pKeys.has(String(r[via]).trim()));
        const pn = nounFor(catalog, obj.parent.object), unknown = [...new Set(orphan.map(i => String(rows[i][via]).trim()))];
        if (orphan.length) add(f, { rule_id: 'ORPHAN_RECORD', severity: 'warning', column: via, rows: orphan, title: `${plural(orphan.length, 'record')} belong to ${an(pn)} that isn't in this load`,
          detail: `Record${orphan.length === 1 ? '' : 's'} ${listRecs(orphan)} name${orphan.length === 1 ? 's' : ''} ${unknown.slice(0, 5).map(v => show(v, via)).join(', ')}${unknown.length > 5 ? '…' : ''} in "${via}", but no ${pn} in this load has ${unknown.length === 1 ? 'that' : 'those'} ${wordsFor(obj.parent.via)}${unknown.length === 1 ? '' : 's'}.`,
          recommendation: `Choose the ${pn} each one belongs to (the list holds the ${plural(pKeys.size, pn)} in this load), or leave ${orphan.length === 1 ? 'it' : 'them'} out. If the ${pn} already exists in Oracle, ignore this warning.`,
          auto_fixable: true, fix: { type: 'exclude_rows', column: via, rows: orphan }, options: [...pKeys].sort().slice(0, 200), options_from: 'load', options_kind: obj.parent.object });
        // Child date before the parent's start date (e.g. salary before hire).
        const cd = obj.parent.child_date && col[obj.parent.child_date], cf = cd && formatFromProfile(prof[cd]);
        const start = new Map();
        for (const pf of ofObject[obj.parent.object] || []) {
          const pd = pf.col[obj.parent.parent_date], pk = pf.col[pKeyAttr], pfmt = pd && formatFromProfile(pf.prof[pd]);
          if (pd && pk && pfmt) for (const r of pf.table.rows) { const d = parseDate(r[pd], pfmt); if (r[pk] != null && d && !start.has(String(r[pk]).trim())) start.set(String(r[pk]).trim(), d); }
        }
        {
          if (cd && cf && start.size) {
            // Per person: the latest record before the hire date moves to the hire date (unless one is already on it);
            // older ones describe an earlier period and are left out, so no two records end up on the same date.
            const edits = [], bad = [], exclude = [], early = new Map(), onStart = new Set();
            f.table.rows.forEach((r, i) => {
              const k = String(r[via]).trim(), s = start.get(k), d = parseDate(r[cd], cf); if (!s || !d) return;
              if (dateKey(d) === dateKey(s)) onStart.add(k);
              if (dateKey(d) < dateKey(s)) { bad.push(i); early.set(k, [...(early.get(k) || []), [i, dateKey(d)]]); }
            });
            for (const [k, list] of early) {
              list.sort((x, y) => y[1] - x[1]);
              list.forEach(([i], n) => { if (n === 0 && !onStart.has(k)) edits.push({ row: i, column: cd, value: formatDate(start.get(k), cf) }); else exclude.push(i); });
            }
            if (bad.length) add(f, { rule_id: 'DATE_BEFORE_PARENT', severity: 'error', column: cd, rows: bad, title: `${obj.parent.child_date.split('.').pop()} before the ${obj.parent.object}'s start date`,
              detail: `${plural(bad.length, 'record')} start before the person was hired, which Oracle rejects.`,
              recommendation: `Move ${plural(edits.length, 'record')} to the hire date${exclude.length ? ` and leave out ${plural(exclude.length, 'older record')} from before the hire` : ''}, or correct the dates.`,
              auto_fixable: true, fix: { type: 'cell_edits', edits, exclude } });
          }
        }
      }
    }

    // Address parts some countries require (a US location needs its State in Region2).
    const ctryAttr = obj.attributes.find(a => a.lookup === 'COUNTRY'), cc = ctryAttr && col[ctryAttr.path];
    for (const [ctry, rule] of Object.entries((cc && obj.country_rules) || {})) {
      const inCtry = idx(r => r[cc] != null && String(r[cc]).trim().toUpperCase() === ctry);
      if (!inCtry.length) continue;
      const what = rule.label.split(' (')[0], rc = col[rule.required];
      if (!rc) add(f, { rule_id: 'COUNTRY_REQUIRED', severity: 'error', column: null, needs_value: rule.required, rows: inCtry, title: `${what} is required for ${ctry} addresses`,
        detail: `${plural(inCtry.length, 'record')} are in ${ctry} and no column provides ${rule.required}. Oracle rejects them.`,
        recommendation: `Map the column that holds it to ${rule.required}, or give one value for all records: ${rule.label}.`, auto_fixable: false });
      else {
        const blank = inCtry.filter(i => rows[i][rc] == null || String(rows[i][rc]).trim() === '');
        if (blank.length) add(f, { rule_id: 'REQUIRED_BLANK', severity: 'error', column: rc, rows: blank, title: `${what} is blank for ${ctry} addresses`,
          detail: `${plural(blank.length, 'record')} in ${ctry} have no ${what.toLowerCase()}. Oracle rejects them.`, recommendation: `Fill in ${rule.label}.`, auto_fixable: false });
      }
    }

    if (obj.percent_total) {
      const g = col[obj.percent_total.group_by], v = col[obj.percent_total.value];
      if (g && v) {
        const sums = new Map(); rows.forEach((r, i) => { const k = r[g]; if (k == null) return; const s = sums.get(k) || { t: 0, rows: [] }; s.t += parseNumber(r[v]) ?? 0; s.rows.push(i); sums.set(k, s); });
        const bad = [...sums.values()].filter(s => Math.abs(s.t - obj.percent_total.total) > 0.001);
        if (bad.length) add(f, { rule_id: 'PERCENT_TOTAL', severity: 'error', column: v, rows: bad.flatMap(s => s.rows), title: `Payment split does not total ${obj.percent_total.total}%`,
          detail: `${plural(bad.length, 'person')} have percentages that add up to something else (e.g. ${bad[0].t}%).`,
          recommendation: 'Put the remainder on the primary account, or correct the split per person.', auto_fixable: false });
      }
    }

    if (obj.hierarchy) {
      const cc = col[obj.hierarchy.child], pc = col[obj.hierarchy.parent];
      if (cc && pc) {
        const parent = new Map(); for (const r of rows) if (!parent.has(r[cc])) parent.set(r[cc], r[pc]);
        const inCycle = new Set();
        for (const start of parent.keys()) {
          const seen = []; let n = start;
          while (n != null && parent.has(n) && !seen.includes(n)) { seen.push(n); n = parent.get(n); }
          if (n != null && seen.includes(n)) seen.slice(seen.indexOf(n)).forEach(x => inCycle.add(x));
        }
        if (inCycle.size) add(f, { rule_id: 'HIERARCHY_CYCLE', severity: 'error', column: pc, rows: idx(r => inCycle.has(r[cc])), title: 'Circular parent references',
          detail: `${[...inCycle].map(v => show(v, cc)).join(' → ')} point to each other.`, recommendation: 'Choose the correct parent for one of them to break the loop.', auto_fixable: false });
      }
    }
  }

  // A referenced job, location, grade or department must already exist on the first date a record uses it; Oracle otherwise
  // answers "not a valid value" for the reference. The fix moves the reference record's start date back to that date.
  for (const [object, need] of Object.entries(needBy)) {
    const tobj = catalog.object(object);
    for (const pf of ofObject[object] || []) {
      const dc = pf.col[tobj.start_date], kc = pf.col[need.key], fmt = dc && formatFromProfile(pf.prof[dc]);
      if (!dc || !kc || !fmt) continue; // no start-date column: the catalog default (1951/01/01) is used, which is early enough
      const bad = [], edits = [];
      pf.table.rows.forEach((r, i) => {
        const k = r[kc] == null ? null : String(r[kc]).trim(), d = parseDate(r[dc], fmt), first = k && need.at.get(k);
        if (d && first && dateKey(first) < dateKey(d)) { bad.push(i); edits.push({ row: i, column: dc, value: formatDate(first, fmt) }); }
      });
      const users = [...need.by].join(' and ');
      if (bad.length) add(pf, { rule_id: 'REFERENCE_STARTS_LATER', severity: 'error', column: dc, rows: bad, title: `${object}s start after the ${users} records that use them`,
        detail: `${plural(bad.length, `${object} record`)} start later than the first ${users} record that refers to them, so Oracle rejects those ${users} records ("not a valid value").`,
        recommendation: `Move each start date back to the first date it is used, or correct the dates in the ${users} file.`, auto_fixable: true, fix: { type: 'cell_edits', edits, exclude: [] } });
    }
  }

  issues.sort((a, b) => a.wave - b.wave || a.file_path.localeCompare(b.file_path) || SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || a.rule_id.localeCompare(b.rule_id));
  issues.forEach(i => { i.code = `V-${createHash('sha256').update(i.fingerprint).digest('hex').slice(0, 6).toUpperCase()}`; });
  return { issues, mappings: plan };
}
