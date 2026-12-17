// HDL writer: approved mappings + (fixed) legacy tables → .dat files, one per business object, in load order.
// Records that cannot be written are not guessed at: they are reported with the reason and left out.
import { readFileSync } from 'node:fs';
import { parseDate, toHdlDate, parseNumber, parseQuantity, hdlEscape, EMAIL } from './values.js';
import { checkMappings } from './mapper.js';
import { upgradeMappings } from './catalog.js';

const LAYOUT = JSON.parse(readFileSync(new URL('../catalog/components.json', import.meta.url), 'utf8'));
const NID_TYPE = { US: 'SSN', CA: 'SIN', GB: 'NI' };

class RecordError extends Error {}
const dayBefore = d => { const t = new Date(`${d.replace(/\//g, '-')}T00:00:00Z`); t.setUTCDate(t.getUTCDate() - 1); return t.toISOString().slice(0, 10).replace(/-/g, '/'); };

/**
 * files: [{ path, object, table }]; mappings: rows with { source_path, source_field, target_attribute, transform_spec }.
 * A file may feed several objects: mappings are matched on (source_path, object_name).
 * opts: { sourceSystemOwner, mask(value, path, column) → display string for values quoted in reasons and keys }.
 * Returns { dat: [{ object, file_name, text, lines, records }], results: { [object]: { records, written, rejected: [...] } }, notes: [{ note, count, records }] }.
 */
export function writeHdl(catalog, files, mappings, opts = {}) {
  mappings = upgradeMappings(mappings);
  const owner = opts.sourceSystemOwner || 'HRC_SQLLOADER';
  if (!/^[A-Z0-9_]{1,30}$/.test(owner)) throw new Error('source system owner must be upper-case letters, digits or _');
  const bad = checkMappings(catalog, mappings);
  if (bad.length) throw new Error(`mappings cannot be used: ${bad.slice(0, 5).join('; ')}`);
  const mask = opts.mask || (v => v);
  const notes = new Map(); // grouped: same note for many records is counted once
  const note = (text, path, record) => { const n = notes.get(text) || { note: text, count: 0, records: [] }; n.count++; if (record && n.records.length < 5) n.records.push(`${path}#${record}`); notes.set(text, n); };
  const forFile = (path, object) => mappings.filter(m => (m.source_path || '') === path && m.object_name === object);

  // Values per record, by catalog path.
  function valuesOf(f, row, attrs, maps, rec) {
    const out = {}, problems = [], freq = {};
    const q = (v, col) => `"${mask(v, f.path, col)}"`;
    for (const m of maps) {
      const attr = attrs.get(m.target_attribute); if (!attr) continue;
      const s = m.transform_spec || { type: 'trim' };
      let v;
      if (s.type === 'constant') v = s.value;
      else if (s.type === 'derive') continue; // after the direct values
      else {
        const raw = row[m.source_field];
        v = raw == null ? null : String(raw).trim() || null;
        if (v != null) switch (s.type) {
          case 'date': { const p = s.from && parseDate(v, s.from); if (!p) { problems.push(`${m.source_field} ${q(v, m.source_field)} is not a ${s.from} date`); v = null; } else v = toHdlDate(p); break; }
          case 'lookup': { const c = catalog.lookupCode(s.lookup, v); if (c == null) { problems.push(`${m.source_field} ${q(v, m.source_field)} is not a ${s.lookup} code`); v = null; } else v = c; break; }
          case 'email': if (EMAIL.test(v)) v = v.toLowerCase(); else { if (rec) note(`${m.source_field}: invalid email left out (the person is still loaded)`, f.path, rec); v = null; } break;
          case 'number': {
            // "45 W" is 45 hours a week: the number goes here and, where the object has one, W into its frequency field.
            const qn = parseQuantity(v);
            if (qn == null) { problems.push(`${m.source_field} ${q(v, m.source_field)} is not a number`); v = null; break; }
            if (qn.frequency && attr.unit_into) freq[attr.unit_into] = qn.frequency;
            v = String(qn.n); break;
          }
          default: break;
        }
      }
      if (v != null) out[attr.path] = v;
    }
    for (const [p, fq] of Object.entries(freq)) if (out[p] == null) out[p] = fq; // a frequency given in the file wins
    for (const m of maps) if (m.transform_spec?.type === 'derive' && attrs.has(m.target_attribute) && out[m.target_attribute] == null) {
      const [fn, from] = m.transform_spec.fn.split(':');
      const v = derive(...fnArgs(fn), out[from], f.path, rec);
      if (v != null) out[m.target_attribute] = v;
    }
    return { out, problems };
  }

  // Cross-file lookups used by derivations (built from the files in this load).
  const ctx = { locCountry: new Map(), deptName: new Map(), asgByPerson: new Map(), personStart: new Map(), personLeg: new Map() };
  const built = files.map(f => ({ f, maps: forFile(f.path, f.object), attrs: new Map(catalog.object(f.object).attributes.map(a => [a.path, a])) }));
  for (const b of built) if (!b.maps.length) throw new Error(`${b.f.path} has no approved mappings for ${b.f.object}`);
  // Reference values in waves: locations and departments first, then workers' assignment numbers (mapped or derived),
  // so salaries, payment methods and managers point at the assignment number the worker actually gets.
  for (const objs of [['Location', 'Department'], ['Worker']]) for (const b of built) if (objs.includes(b.f.object)) for (const row of b.f.table.rows) {
    const { out } = valuesOf(b.f, row, b.attrs, b.maps, null);
    if (b.f.object === 'Location' && out['Location.LocationCode']) ctx.locCountry.set(out['Location.LocationCode'], out['Location.Country']);
    if (b.f.object === 'Department' && out['Organization.SourceSystemId']) ctx.deptName.set(out['Organization.SourceSystemId'], out['Organization.Name']);
    if (b.f.object === 'Worker' && out['Worker.PersonNumber'] && out['Assignment.AssignmentNumber'] && !ctx.asgByPerson.has(out['Worker.PersonNumber']))
      ctx.asgByPerson.set(out['Worker.PersonNumber'], out['Assignment.AssignmentNumber']);
    if (b.f.object === 'Worker' && out['Worker.PersonNumber'] && !ctx.personStart.has(out['Worker.PersonNumber'])) {
      if (out['Worker.StartDate']) ctx.personStart.set(out['Worker.PersonNumber'], out['Worker.StartDate']);
      if (out['PersonName.LegislationCode']) ctx.personLeg.set(out['Worker.PersonNumber'], out['PersonName.LegislationCode']);
    }
  }
  // 'name=arg' passes one argument: fn:primary_if=HOME:PersonAddress.AddressType gives Y for HOME, N otherwise.
  function fnArgs(spec) { const [name, arg] = spec.split('='); return [name, arg]; }
  function derive(fn, arg, v, path, rec) {
    switch (fn) {
      case 'assignment_number': return v == null ? null : ctx.asgByPerson.get(v) ?? `E${v}`;
      case 'work_terms_number': return v == null ? null : `ET${v.replace(/^E/, '')}`;
      case 'legislation_from_location': return v == null ? null : ctx.locCountry.get(v) ?? null;
      case 'department_name': {
        if (v == null) return null;
        const n = ctx.deptName.get(v);
        if (n == null && rec) note(`department ${mask(v, path, null)} is not in this load: DepartmentName is left empty`, path, rec);
        return n ?? null;
      }
      case 'department_name_or_value': { // required references (positions): a department already in Oracle is named as given
        if (v == null) return null;
        const n = ctx.deptName.get(v);
        if (n == null && rec) note(`department ${mask(v, path, null)} is not in this load: it is sent as the department name, so it must match a department in Oracle`, path, rec);
        return n ?? v;
      }
      case 'national_id_type': return v == null ? null : NID_TYPE[v] ?? null;
      case 'ppm_code': return `PPM${v ?? 1}`;
      // Values taken from the worker in this load (dated child records start when the person starts).
      case 'person_start': {
        if (v == null) return null;
        const d = ctx.personStart.get(v);
        if (d == null && rec) note(`person ${mask(v, path, null)} is not in this load: map a start date column for these records`, path, rec);
        return d ?? null;
      }
      case 'person_legislation': return v == null ? null : ctx.personLeg.get(v) ?? null;
      case 'flag_if': return v == null || v === '' ? null : 'Y';
      case 'primary_if': return v == null ? null : (v === arg ? 'Y' : 'N');
      default: throw new Error(`unknown derivation ${fn}`);
    }
  }

  const byObject = new Map();
  for (const b of built) {
    const layout = catalog.layouts?.[b.f.object] ?? LAYOUT[b.f.object]; if (!layout) throw new Error(`no HDL layout for ${b.f.object}`);
    for (const p of layout.not_written || []) if (b.maps.some(m => m.target_attribute === p && m.source_field !== '(constant)'))
      note(`${p} is mapped but not written in ${layout.file} (not supported yet; see TDD 06)`, b.f.path, null);
    const keyAttr = catalog.object(b.f.object).key?.[0] || layout.components[0].ssid.match(/\{([^}|]+)/)?.[1];
    const keyCol = b.maps.find(m => m.target_attribute === keyAttr)?.source_field;
    // Template components write SourceSystemOwner/SourceSystemId only when a SourceSystemId is mapped for the object.
    const keyed = new Set(layout.components.filter(c => !c.optional_ssid || mappings.some(m => m.object_name === b.f.object && m.target_attribute === c.optional_ssid)).map(c => c.name));
    const res = byObject.get(b.f.object) || { layout, keyed, lines: new Map(layout.components.map(c => [c.name, []])), records: 0, written: 0, rejected: [], seen: new Set() };
    byObject.set(b.f.object, res);
    // History (date-effective rows): several rows per key, one per change date. Components marked 'dated' are written for
    // every row with its own start and end date; the others only for the first (hire) row. Rows are worked in date order.
    const obj = catalog.object(b.f.object), hist = obj.history;
    const info = b.f.table.rows.map(() => ({ first: true }));
    let order = b.f.table.rows.map((_, i) => i);
    if (hist) {
      const groups = new Map();
      b.f.table.rows.forEach((row, i) => {
        const { out } = valuesOf(b.f, row, b.attrs, b.maps, null);
        const gv = [].concat(hist.group).map(k => out[k]); if (gv.some(v => v == null)) return;
        const g = gv.join('\u0001');
        if (!groups.has(g)) groups.set(g, []);
        const d = out[hist.date] ?? out[obj.start_date] ?? '', hire = out[obj.start_date];
        if (hire && d && d < hire) { info[i] = { first: false, group: g, early: { d, hire } }; return; } // refused below
        groups.get(g).push({ i, d });
      });
      order = [];
      for (const [g, list] of groups) {
        list.sort((x, y) => x.d.localeCompare(y.d) || x.i - y.i);
        list.forEach((e, n) => { info[e.i] = { first: n === 0, group: g, next: list.slice(n + 1).find(x => x.d > e.d)?.d || null }; order.push(e.i); }); // same-date repeats are refused below
      }
      b.f.table.rows.forEach((_, i) => { if (!info[i].group || info[i].early) order.push(i); }); // no key, or dated before the start: refused below
    }
    const failedGroups = new Set();
    order.forEach(i => {
      const row = b.f.table.rows[i], h = info[i];
      res.records++;
      const { out, problems } = valuesOf(b.f, row, b.attrs, b.maps, i + 1);
      // Key templates: {path} or {path|default}. HDL dates lose their slashes; other values are used as they are.
      const fill = t => t.replace(/\{([^}]+)\}/g, (_, k) => {
        if (k === '#') return String(i + 1);
        const [path, dflt] = k.split('|'); const v = out[path] ?? dflt;
        if (v == null || v === '') throw new RecordError(`no value for ${path}, needed for the record key`);
        return /^\d{4}\/\d{2}\/\d{2}$/.test(v) ? v.replace(/\//g, '') : String(v);
      });
      const ssid = {}, lines = [];
      const first = out[obj.start_date] ?? null;
      const start = h.first ? (first ?? (hist ? out[hist.date] : null)) : out[hist.date];
      try {
        if (problems.length) throw new RecordError(problems.join('; '));
        if (h.early) throw new RecordError(`change dated ${h.early.d} is before the start date ${h.early.hire}`);
        if (hist && !h.first) {
          if (failedGroups.has(h.group)) throw new RecordError('the first record for this key was not written, so its later changes are left out');
          if (!start) throw new RecordError(`no value for ${hist.date}, needed for a change record`);
          const hire = out[obj.start_date];
          if (hire && start <= hire) throw new RecordError(`change dated ${start} is not after the start date ${hire}`);
        }
        layout.components.forEach((c, ci) => {
          if (!h.first && !c.dated) { try { ssid[c.name] = fill(c.ssid); } catch { /* optional component */ } return; }
          if (c.when && out[c.when] == null) return;
          if (c.when_any && !Object.values(c.fields).some(src => src.startsWith('attr:') && out[src.slice(5).replace(/!$/, '')] != null)) return;
          const id = res.keyed.has(c.name) ? fill(c.ssid) : null;
          if (id && id.length > 120) throw new RecordError(`${c.name}: key longer than 120 characters`);
          const vals = [];
          for (const [field, src] of Object.entries(c.fields)) {
            const req = src.endsWith('!'), s = req ? src.slice(0, -1) : src;
            let v;
            if (s.startsWith('attr:')) v = out[s.slice(5)];
            else if (s.startsWith('const:')) v = s.slice(6);
            else if (s.startsWith('ssid:')) v = ssid[s.slice(5)];
            else if (s.startsWith('fn:')) { const [, fn, from] = s.split(':'); v = derive(...fnArgs(fn), out[from], b.f.path, i + 1); }
            else if (s === 'hist:start') v = start;
            else if (s === 'hist:end') v = h.next ? dayBefore(h.next) : null;
            else if (s.startsWith('hist:action:')) { const [, , firstCode, changeCode] = s.split(':'); v = h.first ? firstCode : (hist?.action && out[hist.action]) || changeCode; }
            if (req && (v == null || v === '')) {
              if (ci === 0 || !c.when) throw new RecordError(`${c.name}.${field} has no value`);
              note(`${c.name} left out because ${field} has no value (the person is still loaded)`, b.f.path, i + 1); return;
            }
            vals.push(v);
          }
          ssid[c.name] = id;
          lines.push([c.name, (id == null ? ['MERGE', c.name, ...vals] : ['MERGE', c.name, owner, id, ...vals]).map(hdlEscape).join('|')]);
        });
        if (!lines.length) throw new RecordError('nothing to write: every mapped column is empty');
        const rootId = ssid[layout.components[0].name];
        const seenKey = rootId == null ? null : `${rootId}${hist ? `|${start}` : ''}`; // without keys, Oracle's user keys decide
        if (seenKey != null && res.seen.has(seenKey)) throw new RecordError(`the same record key${hist ? ' and date' : ''} appears earlier in the load (${keyCol ? mask(out[keyAttr], b.f.path, keyCol) : 'key'})`);
        if (seenKey != null) res.seen.add(seenKey);
        for (const [name, line] of lines) res.lines.get(name).push(line);
        res.written++;
        // Which source rows each record key came from (opts.index), to correct records Oracle refused.
        if (opts.index && rootId != null) ((opts.index[b.f.object] ||= {})[rootId] ||= []).push({ path: b.f.path, record: i + 1, values: out });
      } catch (e) {
        if (!(e instanceof RecordError)) throw e;
        if (hist && h.first && h.group != null) failedGroups.add(h.group);
        res.rejected.push({ file: b.f.path, record: i + 1, key: out[keyAttr] == null ? null : mask(out[keyAttr], b.f.path, keyCol), reason: e.message });
      }
    });
  }

  // Objects that share an HDL file (for example Worker, PersonAddress and PersonPhone all go in Worker.dat) are written into
  // one .dat, each component with its own METADATA line, in load order. Oracle reports load status per file.
  const files_ = new Map(), results = {};
  // In a shared file the object the file is named after comes first (Worker before PersonAddress), so it is the file's root.
  const owns = res => (res.layout.components[0].name === res.layout.file.replace(/\.dat$/i, '') ? 0 : 1);
  for (const [object, res] of [...byObject].sort((x, y) => catalog.object(x[0]).wave - catalog.object(y[0]).wave || owns(x[1]) - owns(y[1]))) {
    results[object] = { records: res.records, written: res.written, rejected: res.rejected };
    if (!res.written) continue;
    const e = files_.get(res.layout.file) || { objects: [], parts: [], records: 0, wave: catalog.object(object).wave };
    files_.set(res.layout.file, e);
    e.objects.push(object); e.records += res.written;
    for (const c of res.layout.components) {
      const ls = res.lines.get(c.name); if (!ls.length) continue;
      e.parts.push(['METADATA', c.name, ...(res.keyed.has(c.name) ? ['SourceSystemOwner', 'SourceSystemId'] : []), ...Object.keys(c.fields)].join('|'), ...ls);
    }
  }
  const dat = [...files_].map(([file_name, e]) => ({ object: e.objects.join(', '), objects: e.objects, file_name, text: e.parts.join('\n') + '\n',
    lines: e.parts.length, records: e.records, wave: e.wave })); // lines include METADATA lines
  return { dat, results, notes: [...notes.values()] };
}
