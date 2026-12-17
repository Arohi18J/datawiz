// Load-error resolution (D-051): turn Oracle's messages for refused records into proposed corrections, using the
// values Oracle itself holds (looked up read-only on the pod). Nothing is applied here: a person chooses, and a
// correction run carries only the corrected records through the usual approvals.

import { readFileSync } from 'node:fs';

// What DataWiz knows about Oracle's HDL errors (catalog/errors.json, D-056): how to recognise each message, what it means,
// what a person can do, and whether DataWiz can fix it from Oracle's own data.
const KB = JSON.parse(readFileSync(new URL('../catalog/errors.json', import.meta.url), 'utf8')).rules
  .map(r => ({ ...r, patterns: r.patterns.map(p => ({ ...p, re: new RegExp(p.rx, 'i') })) }));
const camel = w => String(w).trim().split(/[\s_]+/).filter(Boolean).map(x => x[0].toUpperCase() + x.slice(1).toLowerCase()).join('');

/** The knowledge-base rule a message matches: { rule, title, explain, steps, fix, attribute, value, lookup, max } or null. */
export function classify(text) {
  const t = String(text ?? '');
  for (const r of KB) for (const p of r.patterns) {
    const m = p.re.exec(t); if (!m) continue;
    let attribute = p.attr ? m[p.attr] ?? null : null;
    if (attribute && (p.words || p.column)) attribute = camel(attribute);
    if (attribute && !/^[A-Za-z]\w*$/.test(attribute)) attribute = null;
    return { rule: r.id, title: r.title, explain: r.explain, steps: r.steps, fix: r.fix, slots: r.slots || null, attribute,
      value: p.value ? (m[p.value] ?? '').trim() || null : null, lookup: p.lookup ? m[p.lookup] : null, max: p.max ? Number(m[p.max]) : null };
  }
  return null;
}
// Oracle sometimes sends a message with its blanks unfilled ({0}, {1}...): fill them from the record it is about.
const lastSeg = p => String(p).split('.').pop();
function fillSlots(message, slots, values) {
  if (!slots || !values) return message;
  return String(message).replace(/\{(\d+)\}/g, (all, n) => {
    for (const name of [].concat(slots[n] || [])) { const k = Object.keys(values).find(p => lastSeg(p) === name); if (k && values[k] != null) return String(values[k]); }
    return all;
  });
}
const SHOW = ['PersonNumber', 'AssignmentNumber', 'PlanName', 'AbsenceType', 'ElementName', 'ProcDate', 'StartDate', 'EndDate', 'EffectiveStartDate', 'DateFrom',
  'JobCode', 'PositionCode', 'LocationCode', 'DepartmentName', 'GradeCode', 'BusinessUnitName'];
/** The few values that identify a record, for showing next to an explanation (personal attributes are already left out). */
export function recordSummary(values) {
  if (!values) return '';
  const seen = new Set(), out = [];
  for (const name of SHOW) for (const [k, v] of Object.entries(values)) if (lastSeg(k) === name && v != null && !seen.has(name)) { seen.add(name); out.push(`${name} ${v}`); }
  return out.slice(0, 4).join(' · ');
}

export function parseMessage(text) { const c = classify(text); return c?.fix === 'reference' && c.attribute ? { attribute: c.attribute, value: c.value } : null; }

// Oracle names some attributes by their ID; the file carries the code or name.
const SAME = { OrganizationId: 'DepartmentName', DepartmentId: 'DepartmentName', EntryGradeId: 'EntryGradeCode', BusinessUnitId: 'BusinessUnitName', LegalEmployerId: 'LegalEmployerName',
  Department: 'DepartmentName', Organization: 'DepartmentName', BusinessUnit: 'BusinessUnitName', LegalEmployer: 'LegalEmployerName' };
// A set code must be the set its record lives in: look the record up by its own code.
const SET_FROM = [[/^LocationSet/, 'location', ['LocationCode']], [/^JobSet/, 'job', ['JobCode']], [/^(Entry)?GradeSet/, 'grade', ['EntryGradeCode', 'GradeCode']],
  [/^(Department|Organization)Set/, 'department', ['DepartmentName']]];
// The set attribute that goes with a reference: LocationCode → LocationSetCode, JobCode → JobSetCode, EntryGradeCode → EntryGradeSetCode.
const SET_ATTR = { location: n => n.replace(/Code$/, 'SetCode'), job: n => n.replace(/Code$/, 'SetCode'), grade: n => n.replace(/Code$/, 'SetCode') };
const KIND = [[/^Location/, 'location'], [/^Job/, 'job'], [/^(Entry)?Grade/, 'grade'], [/^(Department|Organization)/, 'department'], [/^Position/, 'position'],
  [/^BusinessUnit/, 'business_unit'], [/^LegalEmployer/, 'legal_employer'], [/Set(Code|Id)$/, 'set']];
const KEY_FIELD = { location: 'LocationCode', job: 'JobCode', grade: 'GradeCode', department: 'Name', position: 'PositionCode', business_unit: 'Name', legal_employer: 'Name', set: 'SetCode' };

const last = p => p.split('.').slice(1).join('.');
function findAttr(obj, name) {
  const cands = [SAME[name], name, name.replace(/Id$/, 'Code'), name.replace(/Id$/, 'Name'), name.replace(/Id$/, ''), `${name}Code`, `${name}Name`].filter(Boolean);
  for (const c of cands) { const a = obj.attributes.find(x => last(x.path) === c); if (a) return a; }
  return null;
}

/**
 * failures: [{ object, key, message }]; records: { [object]: { [key]: [{ path, record, values }] } } from writeHdl's index.
 * Returns { proposals, guidance, unmatched }: corrections DataWiz can make (some after a lookup in Oracle), explanations with
 * steps for what a person must sort out, and messages DataWiz has not seen before.
 */
export function planResolution(catalog, failures, records) {
  const groups = new Map(), guides = new Map(), unmatched = [];
  const guide = (c, f, attrPath, rec) => {
    const gk = [c.rule, f.object, attrPath ?? c.attribute ?? ''].join('\u0001');
    const values = rec?.[0]?.values, said = fillSlots(f.message, c.slots, values);
    if (!guides.has(gk)) guides.set(gk, { rule: c.rule, title: c.title, explain: c.explain, steps: c.steps, object: f.object, attribute: attrPath ?? null, example: said, keys: [], records: [] });
    const g = guides.get(gk);
    if (!g.keys.includes(f.key)) { g.keys.push(f.key); if (g.records.length < 20) g.records.push({ key: f.key, detail: recordSummary(values), message: said }); }
  };
  const add = (gk, g, key) => { if (!groups.has(gk)) groups.set(gk, { ...g, keys: [] }); if (!groups.get(gk).keys.includes(key)) groups.get(gk).keys.push(key); };
  for (const f of failures) {
    const obj = catalog.objects[f.object], rec = records?.[f.object]?.[f.key];
    const c = classify(f.message);
    if (!c) { unmatched.push({ object: f.object, key: f.key, detail: recordSummary(rec?.[0]?.values), message: f.message, reason: 'DataWiz has not seen this message before' }); continue; }
    if (c.fix === 'drop_field' && c.attribute && obj) {
      const gk = [f.object, 'drop_field'].join('\u0001');
      if (!groups.has(gk)) groups.set(gk, { object: f.object, attribute: null, oracle_attribute: null, fields: [], current: null, strategy: 'drop_field', kind: null, related: null, message: f.message, rule: c.rule, title: c.title, keys: [] });
      const g = groups.get(gk); if (!g.fields.includes(c.attribute)) g.fields.push(c.attribute);
      g.keys = ['the whole file'];
      g.explanation = `Oracle's ${f.object} file has no column named ${g.fields.join(', ')}, so it refused the whole file before reading any record. DataWiz will leave ${g.fields.length === 1 ? 'that column' : 'those columns'} out of the ${f.object} file for this project and send every ${f.object} record again.`;
      continue;
    }
    const attr = c.attribute && obj ? findAttr(obj, c.attribute) : null;
    if (!rec?.length || !attr || c.fix === 'guide') { guide(c, f, attr?.path, rec); continue; }
    const current = rec[0].values[attr.path] ?? c.value ?? null;
    if (c.fix === 'code' || (c.fix === 'enter' && attr.type === 'lookup')) {
      const lk = attr.type === 'lookup' ? catalog.lookups[attr.lookup] : null;
      if (lk?.codes?.length) {
        const sent = c.value ?? current, best = catalog.lookupCode(attr.lookup, sent ?? current);
        const name = last(attr.path).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
        const list = lk.codes.map(k => (lk.meanings?.[k] ? `${k} (${lk.meanings[k]})` : k)).join(', ');
        add([f.object, attr.path, current, 'code'].join('\u0001'), { object: f.object, attribute: attr.path, oracle_attribute: c.attribute, current, strategy: 'code', kind: null, related: null,
          message: f.message, rule: c.rule, title: c.title, options: [...lk.codes], suggestion: best,
          explanation: `Oracle doesn't accept "${sent}" for ${name}: it takes only one of its codes, ${list}.${best ? ` "${sent}" is ${best} with extra characters, so DataWiz suggests ${best}.` : ' Pick the one these records should have.'}` }, f.key);
        continue;
      }
    }
    if (c.fix === 'enter' || c.fix === 'code') {
      const max = c.max || attr.max;
      const suggestion = c.rule === 'too_long' && current && max ? String(current).slice(0, max) : null;
      add([f.object, attr.path, current, 'enter'].join('\u0001'), { object: f.object, attribute: attr.path, oracle_attribute: c.attribute, current, strategy: 'enter', kind: null, related: null,
        message: f.message, rule: c.rule, title: c.title, explain: c.explain, suggestion, lookup_type: c.lookup }, f.key);
      continue;
    }
    if (c.fix === 'reference_date') {
      const kind = KIND.find(([rx]) => rx.test(c.attribute))?.[1], startAttr = obj.start_date && obj.attributes.find(x => x.path === obj.start_date);
      if (!kind || !startAttr || current == null) { guide(c, f, attr.path); continue; }
      add([f.object, attr.path, current, 'date_ref'].join('\u0001'), { object: f.object, attribute: startAttr.path, oracle_attribute: c.attribute, current: rec[0].values[startAttr.path] ?? null,
        strategy: 'date_ref', kind, related: { attribute: attr.path, value: current }, message: f.message, rule: c.rule, title: c.title }, f.key);
      continue;
    }
    // fix === 'reference'
    const set = SET_FROM.find(([rx]) => rx.test(c.attribute));
    let strategy = 'choose', kind = KIND.find(([rx]) => rx.test(c.attribute))?.[1] ?? null, related = null;
    if (set) {
      const rel = set[2].map(n => obj.attributes.find(x => last(x.path) === n)).find(a => a && rec[0].values[a.path] != null);
      if (rel) { strategy = 'from_related'; kind = set[1]; related = { attribute: rel.path, value: rec[0].values[rel.path] }; }
      else kind = 'set';
    }
    add([f.object, attr.path, current, strategy, related?.value ?? ''].join('\u0001'), { object: f.object, attribute: attr.path, oracle_attribute: c.attribute, current, strategy, kind, related,
      message: f.message, rule: c.rule, title: c.title, on_date: dayOf(obj.start_date && rec[0].values[obj.start_date]) }, f.key);
  }
  // "Oracle stopped the whole file" says nothing more once the column it stopped on has a fix proposed.
  for (const [gk, g] of guides) if (g.rule === 'file_definition' && groups.has([g.object, 'drop_field'].join('\u0001'))) guides.delete(gk);
  // "Held back by another error" adds nothing when the same record has a real error listed.
  const real = new Set([...groups.values()].flatMap(g => g.keys.map(k => `${g.object}\u0001${k}`)).concat([...guides.values()].filter(g => g.rule !== 'cascade').flatMap(g => g.keys.map(k => `${g.object}\u0001${k}`))));
  for (const [gk, g] of guides) if (g.rule === 'cascade') { g.keys = g.keys.filter(k => !real.has(`${g.object}\u0001${k}`)); if (!g.keys.length) guides.delete(gk); }
  // Every other reference in the refused records is checked too, so the next load does not fail on the next one.
  const covered = new Set([...groups.values()].map(g => `${g.object}\u0001${g.attribute}`).concat([...groups.values()].filter(g => g.related).map(g => `${g.object}\u0001${g.related.attribute}`)));
  for (const f of failures) {
    const obj = catalog.objects[f.object], rec = records?.[f.object]?.[f.key]?.[0]; if (!obj || !rec) continue;
    for (const [name, kind] of Object.entries(REF_ATTR)) {
      const a = obj.attributes.find(x => last(x.path) === name), v = a && rec.values[a.path];
      if (!a || v == null || covered.has(`${f.object}\u0001${a.path}`)) continue;
      add([f.object, a.path, v, 'check'].join('\u0001'), { object: f.object, attribute: a.path, oracle_attribute: name, current: v, strategy: 'check', kind, related: null, message: null, on_date: dayOf(obj.start_date && rec.values[obj.start_date]) }, f.key);
    }
  }
  return { proposals: [...groups.values()].map((g, n) => ({ id: `p${n + 1}`, ...g })), guidance: [...guides.values()], unmatched };
}
// Dates as YYYY-MM-DD, whether written 2026/04/01, 2026-04-01 or 2026-04-01T00:00:00.
const dayOf = d => { const m = d && String(d).match(/^(\d{4})[-/](\d{2})[-/](\d{2})/); return m ? `${m[1]}-${m[2]}-${m[3]}` : null; };
// Can a record starting on `day` use this Oracle value? It must have started, not ended, and be active.
const usableOn = (x, day) => !day || ((!dayOf(x.EffectiveStartDate) || dayOf(x.EffectiveStartDate) <= day) && (!dayOf(x.EffectiveEndDate) || dayOf(x.EffectiveEndDate) >= day) && x.ActiveStatus !== 'I');
const NAME_FIELD = { location: 'LocationName', job: 'Name', grade: 'Name', department: 'Name', business_unit: 'Name' };
const REF_ATTR = { LocationCode: 'location', JobCode: 'job', EntryGradeCode: 'grade', GradeCode: 'grade', DepartmentName: 'department', BusinessUnitName: 'business_unit', LegalEmployerName: 'legal_employer' };

const norm = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
// Share of the shorter name's words found in the other ("Mumbai Office" and "Mumbai Bandra Kurla Complex Office": 1).
function wordOverlap(a, b) {
  const w = x => new Set(String(x ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 2));
  const A = w(a), B = w(b); if (!A.size || !B.size) return 0;
  return [...A].filter(t => B.has(t)).length / Math.min(A.size, B.size);
}
function similarity(a, b) { // 1 - normalised edit distance
  a = norm(a); b = norm(b); if (!a || !b) return 0;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return 1 - d[a.length][b.length] / Math.max(a.length, b.length);
}

/** lookup(kind, value?) → { items, unavailable?, message? } (oracle-hcm-mcp lookup_reference). Adds suggestion, options and an explanation. */
export async function finishResolution(plan, lookup) {
  const lists = new Map();
  const listOf = async kind => { if (!lists.has(kind)) lists.set(kind, await lookup(kind).catch(err => ({ items: [], unavailable: true, message: err.message }))); return lists.get(kind); };
  for (const p of plan.proposals) {
    if (p.strategy === 'code' || p.strategy === 'drop_field') continue; // explained and offered when planned
    if (p.strategy === 'enter') {
      p.explanation = `${p.explain}${p.lookup_type ? ` (lookup type ${p.lookup_type})` : ''}${p.suggestion ? ` Suggested: ${p.suggestion}.` : ''}`;
      continue;
    }
    if (p.strategy === 'date_ref') {
      // The referenced value exists from a later date: start the record when it starts.
      const r = await lookup(p.kind, p.related.value).catch(() => ({ items: [], unavailable: true }));
      const item = (r.items || [])[0], from = item?.EffectiveStartDate ? String(item.EffectiveStartDate).slice(0, 10).replace(/-/g, '/') : null, refName = last(p.related.attribute);
      if (!item || !from) { p.suggestion = null; p.explanation = `${refName} ${p.related.value} ${item ? 'has no start date DataWiz can read' : 'was not found'} in Oracle; check the date it becomes active there and start the records on or after it.`; continue; }
      p.suggestion = !p.current || p.current < from ? from : null; p.evidence = item;
      p.explanation = `${refName} ${p.related.value} starts in Oracle on ${from}${p.current ? `, but these records start on ${p.current}` : ''}. Start them on ${from} or later${p.suggestion ? '' : ', or check whether it was ended before the records\' date'}.`;
      continue;
    }
    if (p.strategy === 'check') {
      const r = await lookup(p.kind, p.current).catch(() => ({ unavailable: true }));
      const hit = (r.items || [])[0];
      if (r.unavailable || (hit && usableOn(hit, p.on_date))) { p.drop = true; continue; } // usable in Oracle, or cannot be checked here
      if (hit) { p.strategy = 'choose'; p.precheck = true; p.message = `${last(p.attribute)} ${p.current} cannot be used on ${p.on_date} in Oracle, so Oracle would refuse these records next.`; }
      else {
      p.message = `${last(p.attribute)} ${p.current} is not in Oracle, so Oracle would refuse these records next.`;
      p.strategy = 'choose'; p.precheck = true;
      }
    }
    if (!p.kind) { p.explanation = `DataWiz cannot look up valid ${p.oracle_attribute} values; enter the value Oracle expects.`; p.suggestion = null; continue; }
    if (p.strategy === 'from_related') {
      const r = await lookup(p.kind, p.related.value).catch(err => ({ items: [], unavailable: true, message: err.message }));
      const relName = last(p.related.attribute);
      if (r.unavailable) { p.explanation = `${r.message}; enter the set code of ${relName} ${p.related.value} by hand.`; p.suggestion = null; continue; }
      const item = r.items[0];
      if (!item) {
        // The record points at a location (job, grade...) Oracle does not have. Offer the ones it has: choosing one changes
        // the record's code and its set code together. Loading the missing one first is the other way.
        const setValue = p.current;
        const setKnown = setValue ? ((await lookup('set', setValue).catch(() => ({ items: [] }))).items || []).length > 0 : false;
        const l = await listOf(p.kind), field = KEY_FIELD[p.kind];
        const setOf = Object.fromEntries((l.items || []).filter(x => x[field]).map(x => [x[field], x.SetCode ?? null]));
        const options = Object.keys(setOf).slice(0, 200);
        const best = options.map(o => [o, similarity(o, p.related.value)]).sort((x, y) => y[1] - x[1])[0];
        Object.assign(p, { strategy: 'choose_related', attribute: p.related.attribute, current: p.related.value, options,
          paired: { attribute: p.attribute, by_option: setOf }, suggestion: best && best[1] >= 0.6 ? best[0] : null, set_exists: setKnown });
        p.explanation = `${relName} ${p.related.value} is not in Oracle, so its set cannot be read.`
          + (setValue && !setKnown ? ` Set ${setValue} does not exist in Oracle either.` : '')
          + ` Either load ${relName} ${p.related.value} into Oracle first, or choose a ${relName} that Oracle has (${options.length} found): its set code is then filled in as well.`;
        continue;
      }
      p.suggestion = item.SetCode ?? null;
      p.explanation = p.suggestion ? `${relName} ${p.related.value} belongs to set ${p.suggestion} in Oracle; ${last(p.attribute)} must name that set.`
        : `Oracle returned ${relName} ${p.related.value} without its set code; enter it by hand.`;
      p.evidence = item;
      continue;
    }
    // The value may exist but sit in a set this record cannot use: then offer the shared Common set's values.
    const here = p.current != null && !['set'].includes(p.kind) ? await lookup(p.kind, p.current).catch(() => ({ items: [] })) : { items: [] };
    const found = (here.items || [])[0];
    const otherSet = found && found.SetCode && found.SetCode !== 'COMMON';
    const l = otherSet ? await lookup(p.kind, null, { set: 'COMMON' }).catch(err => ({ items: [], unavailable: true, message: err.message })) : await listOf(p.kind);
    if (l.unavailable) { p.explanation = `${l.message}; enter the value Oracle expects.`; p.suggestion = null; continue; }
    const field = KEY_FIELD[p.kind];
    const usable = (l.items || []).filter(x => usableOn(x, p.on_date));
    const notYet = found && !usableOn(found, p.on_date);
    p.options = [...new Set(usable.map(x => x[field]).filter(Boolean))].slice(0, 200);
    // Choosing a value from another set means the record's set code changes with it (LocationCode with LocationSetCode).
    const setAttr = SET_ATTR[p.kind] && p.attribute.replace(/[A-Za-z]+$/, SET_ATTR[p.kind](last(p.attribute)));
    if (setAttr && setAttr !== p.attribute) {
      const setOf = Object.fromEntries(usable.filter(x => x[field]).map(x => [x[field], x.SetCode ?? (otherSet ? 'COMMON' : null)]).filter(([, v]) => v));
      if (Object.keys(setOf).length) p.paired = { attribute: setAttr, by_option: setOf };
    }
    if (found) {
      // Closest by code, or by name (a Mumbai office for a Mumbai office), among the values these records can use.
      const nf = NAME_FIELD[p.kind], nameOf = Object.fromEntries(usable.map(x => [x[field], x[nf]]));
      const best = p.options.map(o => [o, Math.max(similarity(o, p.current) * 0.9, nf && found[nf] && nameOf[o] ? wordOverlap(nameOf[o], found[nf]) : 0)]).sort((x, y) => y[1] - x[1])[0];
      p.suggestion = best && best[1] >= 0.5 && best[0] !== p.current ? best[0] : null;
      p.evidence = found;
      const what = last(p.attribute).replace(/(Code|Name)$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
      if (notYet) {
        const from = dayOf(found.EffectiveStartDate), to = dayOf(found.EffectiveEndDate);
        p.explanation = found.ActiveStatus === 'I' ? `${p.current} is inactive in Oracle, so no record can use it.`
          : from && from > p.on_date ? `${p.current} only starts in Oracle on ${from}, but these records start on ${p.on_date}, so Oracle cannot use it yet.`
          : `${p.current} ended in Oracle on ${to}, before these records start on ${p.on_date}.`;
        p.explanation += ` Choose a ${what} that exists on ${p.on_date} (${p.options.length} found)${p.suggestion ? `; closest: ${p.suggestion}` : ''}${from && from > p.on_date ? `, or start the records on ${from} or later` : ''}.`;
        continue;
      }
      p.explanation = otherSet
        ? `${p.current} is in Oracle, but in set ${found.SetCode}${found.SetName && found.SetName !== found.SetCode ? ` (${found.SetName})` : ''}, which these records cannot use. Anything in the Common set can be used everywhere${p.suggestion ? `; closest: ${p.suggestion}` : ''}.`
        : `${p.current} is in Oracle, yet Oracle refused it here: it may not be active on the record's start date, or not allowed for its business unit. ${p.suggestion ? `Closest other value: ${p.suggestion}.` : 'Choose another value.'}`;
      continue;
    }
    const best = p.options.map(o => [o, similarity(o, p.current)]).sort((x, y) => y[1] - x[1])[0];
    p.suggestion = best && best[1] >= 0.6 ? best[0] : null;
    p.explanation = p.options.length ? `${p.current ?? '(blank)'} is not a valid ${p.oracle_attribute} in Oracle. ${p.suggestion ? `Closest valid value: ${p.suggestion}.` : 'Choose one of the valid values.'}`
      : `Oracle returned no ${p.kind.replace('_', ' ')} values to choose from.`;
  }
  plan.proposals = plan.proposals.filter(p => !p.drop);
  return plan;
}
