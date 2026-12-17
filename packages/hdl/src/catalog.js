// HDL catalog access. Lookups can be overridden per tenant with codes fetched from the pod.
import { readFileSync } from 'node:fs';
import { templateObject } from './template.js';

const load = f => JSON.parse(readFileSync(new URL(`../catalog/${f}`, import.meta.url), 'utf8'));
// Attributes renamed to Oracle's own names, or removed because Oracle's file doesn't have them: mappings saved before keep working.
const HISTORY = (() => { const j = load('objects.json'); return { renamed: j._renamed || {}, removed: new Set(j._removed || []) }; })();
export function upgradeMappings(rows) {
  return (rows || []).filter(m => !HISTORY.removed.has(m.target_attribute)).map(m => (HISTORY.renamed[m.target_attribute] ? { ...m, target_attribute: HISTORY.renamed[m.target_attribute] } : m));
}
export const normName = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

export class Catalog {
  constructor({ objects = load('objects.json').objects, lookups = load('lookups.json'), layouts = load('components.json') } = {}) {
    this.objects = objects;
    this.layouts = layouts; // HDL file layout per object (components.json, plus objects built from templates)
    this.lookups = Object.fromEntries(Object.entries(lookups).filter(([k]) => !k.startsWith('_')));
    for (const o of Object.values(this.objects)) for (const a of o.attributes) a.aliasSet = new Set([...(a.aliases || []), a.path.split('.').pop()].map(normName));
  }
  object(name) { const o = this.objects[name]; if (!o) throw new Error(`unknown business object ${name}`); return o; }
  attribute(objectName, path) { return this.object(objectName).attributes.find(a => a.path === path); }
  /** This catalog without fields Oracle said its file for an object does not have: { object: [field] } (learned per project). */
  withoutFields(omit = {}) {
    const entries = Object.entries(omit || {}).filter(([o, f]) => this.layouts[o] && Array.isArray(f) && f.length);
    if (!entries.length) return this;
    const c = Object.create(this);
    c.layouts = { ...this.layouts };
    for (const [o, fields] of entries) {
      const drop = new Set(fields);
      c.layouts[o] = { ...this.layouts[o], omitted: [...drop], components: this.layouts[o].components.map(k => ({ ...k, fields: Object.fromEntries(Object.entries(k.fields).filter(([f]) => !drop.has(f))) })) };
    }
    return c;
  }
  /** This catalog plus objects built from the project's Oracle HDL templates (see template.js). */
  withTemplates(defs = []) {
    if (!defs.length) return this;
    const c = Object.create(this);
    c.objects = { ...this.objects }; c.layouts = { ...this.layouts };
    // Legacy column names already known for attributes of the same name (PersonNumber ← EMPLID, LegalEmployerName ← COMPANY).
    const known = new Map();
    for (const o of Object.values(this.objects)) for (const x of o.attributes) {
      const n = x.path.split('.').pop(); if (!known.has(n)) known.set(n, new Set());
      for (const al of x.aliases || []) known.get(n).add(al);
    }
    for (const d of defs) {
      if (this.objects[d.name]) continue; // built-in objects keep their own layout
      const { object, layout } = templateObject(d);
      for (const a of object.attributes) {
        const n = a.path.split('.').slice(1).join('.');
        if (!n.endsWith('SourceSystemId')) a.aliases = [...new Set([...(a.aliases || []), ...(known.get(n) || [])])];
        a.aliasSet = new Set([...(a.aliases || []), a.path.split('.').pop()].map(normName));
      }
      c.objects[d.name] = object; c.layouts[d.name] = layout;
    }
    return c;
  }
  /** Override seed lookups with pod values: { SEX: ['M','F','X'] }. */
  withPodLookups(pod = {}) {
    const c = Object.create(this);
    c.lookups = { ...this.lookups };
    for (const [k, codes] of Object.entries(pod)) c.lookups[k] = { codes, synonyms: this.lookups[k]?.synonyms || {} };
    return c;
  }
  /** Map a legacy value to a lookup code, or null when there is no safe match. */
  lookupCode(type, value) {
    const l = this.lookups[type]; if (!l || value == null) return null;
    const v = String(value).trim();
    const exact = l.codes.find(c => c.toLowerCase() === v.toLowerCase());
    if (exact) return exact;
    const syn = l.synonyms?.[v.toLowerCase()]; if (syn) return syn;
    const meaning = Object.entries(l.meanings || {}).find(([, m]) => m.toLowerCase() === v.toLowerCase()); if (meaning) return meaning[0];
    // A code with a number or label around it ("1 APPROVED", "APPROVED - Approved", "Approved (APPROVED)"): exactly one code among the words.
    const words = v.toUpperCase().split(/[^A-Z0-9_]+/).filter(Boolean), hits = l.codes.filter(c => words.includes(c.toUpperCase()));
    if (hits.length === 1 && hits[0].length > 1 && words.filter(w => !/^\d+$/.test(w)).every(w => w === hits[0].toUpperCase() || (l.meanings?.[hits[0]] || '').toUpperCase().split(/\s+/).includes(w))) return hits[0];
    // A longer description that names exactly one code's synonym as a word ("Full Time Employee" -> employee -> E).
    if (words.length > 1) {
      const by = new Set(words.map(w => l.synonyms?.[w.toLowerCase()]).filter(Boolean));
      if (by.size === 1) return [...by][0];
    }
    return null;
  }
}
