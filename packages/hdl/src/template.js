// Business objects built from an Oracle HDL file template (HCM Data Loader: View Business Objects > Generate File Template).
// A template is a .dat file whose METADATA lines name each component and its attributes, exactly as the pod expects them.
// DataWiz turns it into a catalog object: one attribute per component attribute, written in the template's order.
// Nothing is guessed: which attributes are required, and the keys, are what the person maps (Oracle checks the rest).
import { normName } from './catalog.js';

export const TEMPLATE_WAVE = 6;
const NAME_RX = /^[A-Z][A-Za-z0-9]{1,79}$/;
const MAX_COMPONENTS = 60, MAX_ATTRIBUTES = 500;
const KEYS = new Set(['sourcesystemowner', 'sourcesystemid']);

// HDL escapes | as \| inside values; METADATA names never contain it, but split the same way to be safe.
const splitLine = line => line.split(/(?<!\\)\|/).map(s => s.trim());

/** Parse one template file. Returns { name, file, components: [{ name, attributes: [...] }] } or throws a plain message. */
export function parseTemplate(text, fileName) {
  const base = String(fileName || '').split(/[\\/]/).pop();
  const m = /^([A-Za-z][A-Za-z0-9]*)\.dat$/i.exec(base);
  if (!m) throw new Error(`${base || 'the file'}: a template is the .dat file Oracle generates, named after its business object (for example PersonAccrualDetail.dat)`);
  const name = m[1][0].toUpperCase() + m[1].slice(1);
  if (!NAME_RX.test(name)) throw new Error(`${base}: the business object name must be letters and digits, up to 80`);
  const components = [], seen = new Set();
  for (const raw of String(text).replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!/^METADATA\|/i.test(line)) continue; // SET, COMMENT, MERGE and blank lines are ignored
    const [, comp, ...attrs] = splitLine(line);
    if (!comp || !/^[A-Za-z][A-Za-z0-9]{0,79}$/.test(comp)) throw new Error(`${base}: "${String(comp).slice(0, 40)}" is not a component name`);
    if (seen.has(comp)) continue; // the first METADATA line of a component is its layout
    seen.add(comp);
    const list = [], names = new Set();
    for (const a of attrs) {
      if (!a) continue;
      if (a.length > 200 || /[{}\u0000-\u001f.]/.test(a)) throw new Error(`${base}: attribute "${a.slice(0, 40)}" of ${comp} cannot be used`);
      if (KEYS.has(a.toLowerCase()) || names.has(a)) continue;
      names.add(a); list.push(a);
    }
    if (list.length > MAX_ATTRIBUTES) throw new Error(`${base}: ${comp} has more than ${MAX_ATTRIBUTES} attributes`);
    components.push({ name: comp, attributes: list });
    if (components.length > MAX_COMPONENTS) throw new Error(`${base}: more than ${MAX_COMPONENTS} components`);
  }
  if (!components.length) throw new Error(`${base}: no METADATA lines found; generate the template in Oracle (HCM Data Loader > View Business Objects > Generate File Template)`);
  if (!components.some(c => c.attributes.length)) throw new Error(`${base}: the METADATA lines list no attributes`);
  return { name, file: `${name}.dat`, components };
}

const isDate = a => /(Date|DateFrom|DateTo)$/.test(a.replace(/\(.*\)$/, ''));

/** Catalog object and HDL layout for a parsed template. */
export function templateObject(def) {
  const attributes = [], components = [];
  for (const c of def.components) {
    const fields = {};
    attributes.push({ path: `${c.name}.SourceSystemId`, type: 'key', max: 100, template: true, aliases: ['sourcesystemid'] });
    for (const a of c.attributes) {
      const plain = a.replace(/\(.*\)$/, '');
      attributes.push({ path: `${c.name}.${a}`, type: isDate(a) ? 'date' : 'text', template: true,
        aliases: [...new Set([normName(a), normName(plain)].filter(x => x.length >= 2))] });
      fields[a] = `attr:${c.name}.${a}`;
    }
    // A component is written for a record only when it has a value; its SourceSystemId only when someone mapped one
    // (otherwise Oracle matches the record on its user keys, such as PersonNumber and PlanName).
    components.push({ name: c.name, ssid: `{${c.name}.SourceSystemId}`, optional_ssid: `${c.name}.SourceSystemId`, when_any: true, fields });
  }
  return {
    object: { file: def.file, wave: TEMPLATE_WAVE, verified: false, template: true, components: def.components.map(c => c.name), attributes },
    layout: { file: def.file, components }
  };
}
