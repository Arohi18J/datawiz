// Provisional mapping: legacy columns → HDL attributes, from catalog aliases and column profiles.
// Used by pre-verification so rules know what each column will become. P4 refines it with tenant
// memory (pgvector) and the LLM, and a person approves the final mapping at the mapping gate.
import { normName } from './catalog.js';
import { formatFromProfile, parseQuantity } from './values.js';

const TYPE_OK = {
  date: p => p.inferred_type.startsWith('date'),
  number: p => ['integer', 'decimal'].includes(p.inferred_type),
  percent: p => ['integer', 'decimal'].includes(p.inferred_type),
  email: p => p.inferred_type.startsWith('email'),
  key: () => true, text: () => true, lookup: () => true, flag: () => true
};

function score(col, attr) {
  const n = normName(col.name);
  let s = 0;
  if (attr.aliasSet.has(n)) s = 0.95;
  else for (const a of attr.aliasSet) if (a.length >= 4 && (n.includes(a) || a.includes(n) && n.length >= 4)) s = Math.max(s, 0.72);
  if (!s) return 0;
  // Hours written with their unit ("45 W") are numbers for a field that takes the unit into its frequency.
  const quantity = attr.unit_into && (col.number_with_unit || (col.top_values?.length && col.top_values.every(t => parseQuantity(t.value ?? t) != null)));
  if (!TYPE_OK[attr.type](col) && !quantity) s -= 0.3; // an exact alias still maps when the type disagrees (e.g. dates held as text)
  if (attr.type === 'date' && col.inferred_type.startsWith('date')) s += 0.03;
  return s;
}

/** Structured transform (what the writer runs) for a column mapped to an attribute. */
export function specFor(attr, col) {
  if (attr.type === 'date') { const f = formatFromProfile(col); return f ? { type: 'date', from: f } : { type: 'date', from: null }; }
  if (attr.type === 'lookup') return { type: 'lookup', lookup: attr.lookup };
  if (attr.type === 'email') return { type: 'email' };
  if (attr.type === 'number' || attr.type === 'percent') return { type: 'number' };
  return { type: 'trim' };
}

/** Human-readable form of a transform spec, shown in the mapping editor. */
export function describeSpec(s) {
  switch (s.type) {
    case 'date': return s.from ? `date ${s.from} → YYYY/MM/DD` : 'date: format must be confirmed (DD/MM or MM/DD)';
    case 'lookup': return `lookup ${s.lookup} code`;
    case 'email': return 'trim, lower case';
    case 'number': return 'number';
    case 'constant': return `constant ${s.value}`;
    case 'derive': return `derived: ${s.fn}`;
    default: return 'trim';
  }
}

/**
 * profiles: files-mcp column profiles of one file. Returns { mappings, missing } where missing lists required
 * attributes with no column, default or derivation.
 */
export function mapFile(catalog, objectName, profiles) {
  const obj = catalog.object(objectName);
  const cands = [];
  for (const col of profiles) for (const attr of obj.attributes) { const s = score(col, attr); if (s >= 0.6) cands.push({ col, attr, s }); }
  cands.sort((a, b) => b.s - a.s);
  const usedCol = new Set(), usedAttr = new Set(), mappings = [];
  for (const c of cands) {
    if (usedCol.has(c.col.name) || usedAttr.has(c.attr.path)) continue;
    usedCol.add(c.col.name); usedAttr.add(c.attr.path);
    const spec = specFor(c.attr, c.col);
    mappings.push({ source_field: c.col.name, target_attribute: c.attr.path, transform: describeSpec(spec), transform_spec: spec, confidence: Math.round(c.s * 100), origin: 'auto' });
  }
  // Template objects repeat attributes across components (PersonNumber, EffectiveStartDate): one column feeds each of them.
  if (obj.template) for (const a of obj.attributes) {
    if (usedAttr.has(a.path) || a.path.endsWith('.SourceSystemId')) continue;
    const same = mappings.find(m => m.target_attribute.split('.').slice(1).join('.') === a.path.split('.').slice(1).join('.'));
    if (same) {
      const spec = specFor(a, profiles.find(p => p.name === same.source_field));
      usedAttr.add(a.path); mappings.push({ ...same, target_attribute: a.path, transform: describeSpec(spec), transform_spec: spec });
    }
  }
  const missing = [];
  for (const a of obj.attributes) {
    if (usedAttr.has(a.path)) continue;
    if (a.default !== undefined) mappings.push({ source_field: '(constant)', target_attribute: a.path, transform: `constant ${a.default}`, transform_spec: { type: 'constant', value: a.default }, confidence: 80, origin: 'auto' });
    else if (a.derive_fn) mappings.push({ source_field: '(derived)', target_attribute: a.path, transform: a.derive, transform_spec: { type: 'derive', fn: a.derive_fn }, confidence: 70, origin: 'auto' });
    else if (a.required) missing.push(a.path);
  }
  return { mappings, missing };
}

/**
 * Proposal for the mapping step: the alias mapping, adjusted by mappings this tenant approved before
 * (memory: [{ source_field, target_attribute, similarity, approved_count }]: source_field is the column of this file that was
 * searched with store-mcp search_similar_mappings, which can match a differently named column remembered from an earlier load).
 * A remembered mapping wins over an alias guess for the same column when it is a close match.
 */
export function proposeMappings(catalog, objectName, profiles, memory = []) {
  const base = mapFile(catalog, objectName, profiles);
  const obj = catalog.object(objectName);
  const byCol = Object.fromEntries(profiles.map(p => [p.name, p]));
  // Best memory first; once a column or attribute is taken by a recalled mapping, weaker memories for it are skipped.
  const takenCol = new Set(), takenAttr = new Set();
  for (const m of [...memory].sort((x, y) => y.similarity - x.similarity || (y.approved_count || 0) - (x.approved_count || 0))) {
    if (!(m.similarity >= 0.9) || !byCol[m.source_field] || takenCol.has(m.source_field) || takenAttr.has(m.target_attribute)) continue;
    const attr = obj.attributes.find(a => a.path === m.target_attribute); if (!attr) continue;
    takenCol.add(m.source_field); takenAttr.add(attr.path);
    // Drop whatever currently uses this column or this attribute, then apply the remembered pair.
    base.mappings = base.mappings.filter(x => x.source_field !== m.source_field && x.target_attribute !== m.target_attribute);
    const spec = specFor(attr, byCol[m.source_field]);
    base.mappings.push({ source_field: m.source_field, target_attribute: attr.path, transform: describeSpec(spec), transform_spec: spec,
      confidence: Math.min(99, 90 + (m.approved_count || 1)), origin: 'recalled' });
    base.missing = base.missing.filter(x => x !== attr.path);
  }
  // Attributes left without a column after recall get their constant or derivation back.
  const used = new Set(base.mappings.map(x => x.target_attribute));
  for (const a of obj.attributes) if (!used.has(a.path)) {
    if (a.default !== undefined) base.mappings.push({ source_field: '(constant)', target_attribute: a.path, transform: `constant ${a.default}`, transform_spec: { type: 'constant', value: a.default }, confidence: 80, origin: 'auto' });
    else if (a.derive_fn) base.mappings.push({ source_field: '(derived)', target_attribute: a.path, transform: a.derive, transform_spec: { type: 'derive', fn: a.derive_fn }, confidence: 70, origin: 'auto' });
    else if (a.required && !base.missing.includes(a.path)) base.missing.push(a.path);
  }
  base.mappings.sort((x, y) => obj.attributes.findIndex(a => a.path === x.target_attribute) - obj.attributes.findIndex(a => a.path === y.target_attribute));
  return base;
}

const SPEC_TYPES = new Set(['date', 'lookup', 'email', 'number', 'trim', 'constant', 'derive']);
export const DERIVATIONS = new Set(['assignment_number', 'work_terms_number', 'legislation_from_location', 'department_name', 'national_id_type', 'ppm_code', 'person_start', 'person_legislation', 'flag_if', 'primary_if']);

/**
 * Problems that make a mapping set unusable, checked when it is saved and again before a person can approve it.
 * rows: [{ object_name, source_path, source_field, target_attribute, transform_spec }]. complete: also require every required attribute.
 */
export function checkMappings(catalog, rows, { complete = false } = {}) {
  const problems = [];
  const groups = new Map();
  for (const m of rows) {
    const where = `${m.source_path || '(no file)'} ${m.object_name}`;
    let obj; try { obj = catalog.object(m.object_name); } catch { problems.push(`${where}: unknown business object`); continue; }
    if (!obj.attributes.some(a => a.path === m.target_attribute)) problems.push(`${where}: ${m.target_attribute} is not an attribute of ${m.object_name}`);
    const s = m.transform_spec || {};
    if (!SPEC_TYPES.has(s.type)) problems.push(`${where} ${m.source_field}: unknown transform ${s.type ?? '(none)'}`);
    else if (s.type === 'date' && !s.from) problems.push(`${where} ${m.source_field}: date format not confirmed (DD/MM/YYYY or MM/DD/YYYY)`);
    else if (s.type === 'derive' && !DERIVATIONS.has(String(s.fn).split(':')[0].split('=')[0])) problems.push(`${where} ${m.source_field}: unknown derivation ${s.fn}`);
    else if (s.type === 'constant' && (s.value == null || s.value === '')) problems.push(`${where} ${m.target_attribute}: constant has no value`);
    const k = `${m.source_path}\u0001${m.object_name}`;
    groups.set(k, [...(groups.get(k) || []), m]);
  }
  if (complete) for (const [k, ms] of groups) {
    const [path, object] = k.split('\u0001'); let obj; try { obj = catalog.object(object); } catch { continue; }
    const have = new Set(ms.map(m => m.target_attribute));
    for (const a of obj.attributes) if (a.required && !have.has(a.path)) problems.push(`${path} ${object}: required ${a.path} has no source`);
  }
  return problems;
}
