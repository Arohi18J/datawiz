// Readers turn any supported legacy file into { format, columns, rows, meta }. Values are strings or null.
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { parse as parseCsv } from 'csv-parse/sync';
import { XMLParser } from 'fast-xml-parser';
import ExcelJS from 'exceljs';
import JSZip from 'jszip'; // already bundled with exceljs

export const MAX_ROWS = +(process.env.DATAWIZ_MAX_ROWS || 2_000_000);
const norm = v => { if (v === undefined || v === null) return null; const s = String(v); return s.trim() === '' ? null : s; };

/** Decode bytes as UTF-8; fall back to Windows-1252/latin1 and report it. */
export function decode(buf) {
  let text = buf.toString('utf8'), encoding = 'utf-8';
  if (text.includes('�')) { text = buf.toString('latin1'); encoding = 'latin1 (not valid UTF-8)'; }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return { text, encoding };
}

export function detectFormat(path, head) {
  const ext = extname(path).toLowerCase();
  if (ext === '.xlsx' || ext === '.xlsm') return 'xlsx';
  if (ext === '.xls') return 'xls';
  if (ext === '.json' || ext === '.ndjson' || ext === '.jsonl') return 'json';
  if (ext === '.xml') return 'xml';
  const t = head.trimStart();
  if (t.startsWith('<?xml') || t.startsWith('<')) return 'xml';
  if (t.startsWith('[') || t.startsWith('{')) return 'json';
  return sniffDelimiter(head) ? 'delimited' : 'fixed_width';
}

function sniffDelimiter(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim()).slice(0, 20);
  if (lines.length < 1) return null;
  let best = null;
  // A cell holding HDL text (a template's METADATA|Worker|... or MERGE|Worker|... formula) has pipes inside it: then the
  // pipe is part of the values, not what separates the columns.
  const hdlText = lines.some(l => /(^|[,;\t"])\s*(METADATA|MERGE|DELETE)\|[A-Za-z]/.test(l));
  for (const d of hdlText ? [',', ';', '\t'] : [',', ';', '\t', '|']) {
    const counts = lines.map(l => l.split(d).length - 1);
    if (counts[0] > 0 && counts.every(c => c === counts[0]) && (!best || counts[0] > best.n)) best = { d, n: counts[0] };
  }
  if (best) return best.d;
  // Quoted fields can make counts uneven; fall back to the most frequent delimiter on the header line.
  const h = lines[0], c = (hdlText ? [',', ';', '\t'] : [',', ';', '\t', '|']).map(d => [d, h.split(d).length - 1]).sort((a, b) => b[1] - a[1])[0];
  return c[1] >= 2 ? c[0] : null;
}

function readDelimited(text) {
  const delimiter = sniffDelimiter(text);
  const recs = parseCsv(text, { delimiter, relax_column_count: true, skip_empty_lines: true, relax_quotes: true, to: MAX_ROWS + 1 });
  const all = recs.map(r => r.map(x => (x === '' ? null : x)));
  const g = gridTable(all);
  return { columns: g.columns, rows: g.rows, meta: { delimiter: delimiter === '\t' ? 'tab' : delimiter, ragged_rows: recs.slice(g.header_row).filter(r => r.length !== recs[g.header_row - 1].length).length,
    ...(g.header_row > 1 || g.describing_rows ? { header_row: g.header_row, describing_rows: g.describing_rows } : {}) } };
}

/** Fixed width: column boundaries are character positions that are blank on every line. widths overrides. */
function readFixedWidth(text, widths) {
  const lines = text.split(/\r?\n/).filter(l => l.trim()).slice(0, MAX_ROWS + 1);
  let cuts;
  if (widths?.length) { cuts = []; let p = 0; for (const w of widths) { cuts.push([p, p + w]); p += w; } }
  else {
    const len = Math.max(...lines.map(l => l.length));
    const blank = Array.from({ length: len }, (_, i) => lines.every(l => i >= l.length || l[i] === ' '));
    cuts = []; let start = null;
    for (let i = 0; i <= len; i++) {
      if (i < len && !blank[i]) { if (start === null) start = i; }
      else if (start !== null) { cuts.push([start, i]); start = null; }
    }
    // Extend each field to the start of the next so right-aligned values keep their padding area.
    cuts = cuts.map((c, k) => [c[0], k + 1 < cuts.length ? cuts[k + 1][0] : len]);
  }
  const cell = (l, [a, b]) => l.slice(a, b).trim();
  const columns = uniqueNames(cuts.map(c => cell(lines[0], c)));
  const rows = lines.slice(1).map(l => Object.fromEntries(columns.map((c, i) => [c, norm(cell(l, cuts[i]))])));
  return { columns, rows, meta: { layout: cuts.map(([a, b], i) => ({ column: columns[i], start: a, width: b - a })), layout_source: widths?.length ? 'given' : 'inferred' } };
}

function flatten(obj, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = Array.isArray(v) ? JSON.stringify(v) : v;
  }
  return out;
}
function recordsToTable(records, meta = {}) {
  const flat = records.slice(0, MAX_ROWS).map(r => (r && typeof r === 'object' ? flatten(r) : { value: r }));
  const columns = [...new Set(flat.flatMap(Object.keys))];
  return { columns, rows: flat.map(r => Object.fromEntries(columns.map(c => [c, norm(r[c])]))), meta };
}
/** Largest array of objects anywhere in a parsed tree, with its path. */
function largestRecordArray(node, path = '$') {
  let best = null;
  const visit = (n, p) => {
    if (Array.isArray(n)) {
      if (n.length && typeof n[0] === 'object' && (!best || n.length > best.items.length)) best = { items: n, path: p };
      n.forEach((x, i) => i < 3 && visit(x, `${p}[${i}]`));
    } else if (n && typeof n === 'object') for (const [k, v] of Object.entries(n)) visit(v, `${p}.${k}`);
  };
  visit(node, path);
  return best;
}

function readJson(text) {
  let data;
  try { data = JSON.parse(text); }
  catch { data = text.split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l)); return recordsToTable(data, { shape: 'ndjson' }); }
  if (Array.isArray(data)) return recordsToTable(data, { shape: 'array', records_at: '$' });
  const arr = largestRecordArray(data);
  if (!arr) return recordsToTable([data], { shape: 'single object' });
  return recordsToTable(arr.items, { shape: 'nested', records_at: arr.path });
}

function readXml(text) {
  // Entities off: no DOCTYPE expansion (entity-bomb safe); keep every value as text.
  const p = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', parseTagValue: false, parseAttributeValue: false, processEntities: false,
    isArray: (_n, _p, _l, isAttr) => !isAttr });
  const tree = p.parse(text);
  const arr = largestRecordArray(tree);
  if (!arr) return { columns: [], rows: [], meta: { records_at: null } };
  // isArray wraps every child in an array; unwrap single values.
  const unwrap = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Array.isArray(v) && v.length === 1 ? (typeof v[0] === 'object' ? unwrap(v[0]) : v[0]) : Array.isArray(v) ? v.map(x => (typeof x === 'object' ? unwrap(x) : x)) : v]));
  const element = arr.path.split('.').pop();
  return recordsToTable(arr.items.map(x => (typeof x === 'object' ? unwrap(x) : { value: x })), { record_element: element, records_at: arr.path });
}

// Some tools (the .NET Open XML SDK, for example) write every tag with a prefix such as <x:workbook>. Excel opens those
// files; exceljs does not. The same XML without the prefix means exactly the same, so it is rewritten in memory.
const OOXML_NS = ['http://schemas.openxmlformats.org/spreadsheetml/2006/main', 'http://schemas.openxmlformats.org/package/2006/relationships',
  'http://schemas.openxmlformats.org/package/2006/content-types'];
export async function unprefixXlsx(buf) {
  const z = await JSZip.loadAsync(buf);
  let changed = false;
  for (const name of Object.keys(z.files)) {
    if (z.files[name].dir || !/\.(xml|rels)$/i.test(name)) continue;
    let xml = (await z.file(name).async('string')).replace(/^\uFEFF/, '');
    for (const ns of OOXML_NS) {
      const m = new RegExp(`xmlns:([A-Za-z_][\\w.-]*)="${ns.replace(/[./]/g, '\\$&')}"`).exec(xml);
      if (!m || new RegExp(`\\sxmlns="`).test(xml.slice(0, 400))) continue; // a default namespace is already in use: leave it
      const p = m[1];
      xml = xml.replace(new RegExp(`<(/?)${p}:`, 'g'), '<$1').replace(m[0], `xmlns="${ns}"`);
      changed = true;
    }
    z.file(name, xml);
  }
  return changed ? z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) : null;
}

// Excel files are read with exceljs; when it cannot read a workbook (files written by other tools: tables, inline
// strings, absolute part paths, prefixed tags), DataWiz reads the sheet XML itself. Both give the same table.
/**
 * The row that names the columns. Data-migration templates often start with a banner ("Back to Summary | Bank", a title,
 * a merged heading): a row with one distinct value is a banner, not a header. Of the first rows, the header is the first
 * with (nearly) as many distinct texts as the richest row.
 */
export function headerRow(all) {
  const look = all.slice(0, 15);
  const texts = r => [...new Set((r || []).filter(x => x != null && String(x).trim() !== '').map(x => String(x).trim()))];
  const banner = r => { const t = texts(r); return t.length <= 1 || t.every(x => /back to|summary|^←|^<</i.test(x)); };
  const score = r => (banner(r) ? 0 : texts(r).filter(x => !/^-?[\d.,/:\s-]+$/.test(x)).length);
  const best = Math.max(0, ...look.map(score));
  if (best < 2) return Math.max(0, all.findIndex(r => (r || []).filter(x => x !== null).length >= 2));
  return look.findIndex(r => score(r) >= Math.max(2, best * 0.8));
}
// Template rows right under the header that describe the columns rather than hold a record.
const DESCRIBING = /^(key ?type|data ?type|type|mandatory|required\??|is mandatory|optional|format|length|max(imum)? ?length|size|description|field description|definition|example|examples|sample|sample value|default|lookup|lookup type|valid values|hdl attribute|hdl name|attribute( name)?|oracle attribute|oracle field|source|comments?|guidance|instructions?)\s*:?$/i;
// A row whose every value is a key type or data type ("User Key", "String", "Number", "National ID Lookup")...
const TYPE_WORD = /^((user|surrogate|source|natural|primary|foreign|unique|business) ?key|key|string|varchar2?(\(\d+\))?|char(acter)?|text|number|numeric|integer|int|decimal|date|datetime|timestamp|boolean|flag|y\/n|[\w ]*lookup( type| code)?|lov|list of values|free ?text|alphanumeric|email|currency)$/i;
// ...or "is it mandatory": YES / No / Mandatory / Optional / Conditional.
const YES_NO = /^(y|n|yes|no|mandatory|optional|required|conditional(ly)?( mandatory| required)?|m|o|c)$/i;
const ATTR_NAME = v => /^[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+(?:\([A-Za-z]+\))?$/.test(v);
/**
 * Column names, rows and header line of a sheet read as a grid. A template whose header cells are explanations ("Oracle
 * Person number (Can leave blank)") and that lists Oracle's attribute names in a row under them names each such column by
 * its Oracle attribute (PersonNumber); the rows describing the columns are never read as records.
 */
export function gridTable(all) {
  const h = headerRow(all), d = describingRows(all, h), header = all[h] || [];
  const named = all.slice(h + 1, h + 1 + d).filter(r => { const v = (r || []).filter(x => x != null && String(x).trim() !== '').map(x => String(x).trim()); return v.length >= 2 && v.filter(ATTR_NAME).length >= Math.max(2, v.length * 0.6); }).pop();
  const explains = x => /\n/.test(String(x ?? '')) || String(x ?? '').trim().length >= 30;
  const name = i => { const a = named?.[i] != null && String(named[i]).trim(); return a && (header[i] == null || String(header[i]).trim() === '' || explains(header[i])) ? a : header[i] == null || String(header[i]).trim() === '' ? null : String(header[i]).replace(/\s+/g, ' ').trim(); };
  const width = Math.max(header.length, named?.length ?? 0);
  // Columns a template uses to build HDL lines from the others (METADATA|Worker|...) hold no data of their own.
  const keep = Array.from({ length: width }, (_, i) => i).filter(i => name(i) != null && !/^\s*METADATA\|/i.test(name(i)));
  const columns = uniqueNames(keep.map(name));
  const rows = all.slice(h + 1 + d).filter(r => (r || []).some(x => x != null && String(x).trim() !== '')).map(r => Object.fromEntries(columns.map((c, k) => [c, norm(r[keep[k]])])));
  return { columns, rows, header_row: h + 1, describing_rows: d };
}
export function describingRows(all, h) {
  let n = 0;
  for (const r of all.slice(h + 1, h + 9)) {
    const vals = (r || []).filter(x => x != null && String(x).trim() !== '').map(x => String(x).trim());
    // A row of Oracle attribute names under the template's own headings (BankName, CountryCode, PersonNumber...).
    const attrNames = vals.length >= 2 && vals.filter(v => /^[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+(?:\([A-Za-z]+\))?$/.test(v)).length >= Math.max(2, vals.length * 0.6);
    if (!vals.length || !(DESCRIBING.test(vals[0]) || attrNames || vals.every(v => TYPE_WORD.test(v)) || vals.every(v => YES_NO.test(v)))) break;
    n++;
  }
  return n;
}

async function readXlsx(buf, sheetName) {
  try { return await readXlsxExcelJs(buf, sheetName); }
  catch (err) {
    if (/sheet not found/.test(err.message)) throw err;
    try { return await readXlsxDirect(buf, sheetName); }
    catch (err2) { throw new Error(`this Excel file could not be read (${err2.message}); open it in Excel and save it again as .xlsx, or save it as CSV`); }
  }
}

const XP = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', removeNSPrefix: true, parseTagValue: false, trimValues: false,
  isArray: n => ['sheet', 'Relationship', 'si', 'r', 'row', 'c', 'numFmt', 'xf'].includes(n) });
const txt = t => (t == null ? '' : typeof t === 'object' ? (t['#text'] ?? '') : String(t));
const richText = si => (si == null ? '' : si.t != null ? txt(si.t) : (si.r || []).map(r => txt(r.t)).join(''));
const colIndex = ref => { let n = 0; for (const ch of String(ref).replace(/\d+$/, '')) n = n * 26 + ch.toUpperCase().charCodeAt(0) - 64; return n - 1; };
const BUILTIN_DATES = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const serialDate = n => new Date(Date.UTC(1899, 11, 30) + Math.round(n * 86400000)).toISOString().slice(0, 10);

/** Reads the workbook's XML directly (shared or inline strings, numbers, booleans, dates from the cell style). */
export async function readXlsxDirect(buf, sheetName) {
  const z = await JSZip.loadAsync(buf);
  const part = async n => { const f = z.file(n) || z.file(n.replace(/^\//, '')) || Object.values(z.files).find(x => x.name.toLowerCase() === n.replace(/^\//, '').toLowerCase()); return f ? f.async('string') : null; };
  const wbx = await part('xl/workbook.xml'); if (!wbx) throw new Error('no workbook part');
  const sheetsX = XP.parse(wbx).workbook?.sheets?.sheet || [];
  const rels = XP.parse((await part('xl/_rels/workbook.xml.rels')) || '').Relationships?.Relationship || [];
  const target = id => { const r = rels.find(x => x.Id === id); if (!r) return null; const t = String(r.Target); return t.startsWith('/') ? t.slice(1) : `xl/${t.replace(/^\.\//, '')}`; };
  const sst = (XP.parse((await part('xl/sharedStrings.xml')) || '').sst?.si || []).map(richText);
  const st = XP.parse((await part('xl/styles.xml')) || '').styleSheet || {};
  const custom = Object.fromEntries((st.numFmts?.numFmt || []).map(f => [Number(f.numFmtId), String(f.formatCode || '')]));
  const isDateFmt = id => BUILTIN_DATES.has(id) || (custom[id] != null && /[dy]/i.test(custom[id].replace(/"[^"]*"|\[[^\]]*\]/g, '')) && !/^[#0.,%\s]+$/.test(custom[id]));
  const dateStyle = (st.cellXfs?.xf || []).map(x => isDateFmt(Number(x.numFmtId)));
  const sheets = [];
  for (const sh of sheetsX) {
    const path = target(sh.id ?? sh['r:id']); const xml = path && (await part(path)); if (!xml) continue;
    const rows = XP.parse(xml).worksheet?.sheetData?.row || [], all = [];
    for (const r of rows) {
      const cells = [];
      for (const c of r.c || []) {
        const i = c.r ? colIndex(c.r) : cells.length, v = c.v == null ? null : txt(c.v);
        let out;
        if (c.t === 's') out = sst[Number(v)] ?? null;
        else if (c.t === 'inlineStr') out = richText(c.is);
        else if (c.t === 'b') out = v == null ? null : v === '1' ? 'TRUE' : 'FALSE';
        else if (c.t === 'str' || c.t === 'e' || c.t === 'd') out = v;
        else out = v == null || v === '' ? null : dateStyle[Number(c.s || 0)] && !isNaN(Number(v)) ? serialDate(Number(v)) : v;
        cells[i] = out == null || out === '' ? null : out;
      }
      const at = r.r ? Number(r.r) - 1 : all.length;
      if (cells.some(x => x != null)) all[at] = Array.from({ length: cells.length }, (_, k) => cells[k] ?? null);
      if (all.length > MAX_ROWS) break;
    }
    sheets.push({ name: String(sh.name), all: all.filter(Boolean) });
  }
  if (!sheets.length) throw new Error('no readable sheets');
  const isHdl = w => w.all.slice(0, 5).some(r => r.some(v => String(v ?? '').trim().toUpperCase() === 'METADATA' || /^METADATA\|/i.test(String(v ?? ''))));
  const data = sheets.filter(w => w.all.length > 1);
  const ws = sheetName ? sheets.find(w => w.name === sheetName) : data.find(w => !isHdl(w)) || data[0] || sheets[0];
  if (!ws) throw new Error(`sheet not found: ${sheetName}`);
  const width = Math.max(0, ...ws.all.map(r => r.length));
  const all = ws.all.map(r => Array.from({ length: width }, (_, k) => r[k] ?? null));
  const g = gridTable(all);
  return { columns: g.columns, rows: g.rows, meta: { sheet: ws.name, sheets: sheets.map(w => ({ name: w.name, rows: w.all.length })), header_row: g.header_row, describing_rows: g.describing_rows, reader: 'direct' } };
}

async function readXlsxExcelJs(buf, sheetName) {
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buf); } // in memory only; nothing is extracted to disk
  catch (err) {
    const plain = await unprefixXlsx(buf).catch(() => null);
    if (!plain) throw err;
    await wb.xlsx.load(plain);
  }
  const sheets = wb.worksheets.map(w => ({ name: w.name, rows: w.actualRowCount }));
  // Without a sheet named, read the first sheet of data. Sheets already in HDL form (a METADATA column or METADATA lines,
  // as in a mapping workbook) are passed over while a plain data sheet exists.
  const isHdl = w => { let hdl = false; w.eachRow({ includeEmpty: false }, (r, n) => { if (n <= 5 && r.values.some(v => String(v ?? '').trim().toUpperCase() === 'METADATA' || /^METADATA\|/i.test(String(v ?? '')))) hdl = true; }); return hdl; };
  const data = wb.worksheets.filter(w => w.actualRowCount > 1);
  const ws = sheetName ? wb.getWorksheet(sheetName) : data.find(w => !isHdl(w)) || data[0] || wb.worksheets[0];
  if (!ws) throw new Error(sheetName ? `sheet not found: ${sheetName}` : 'workbook has no sheets');
  const val = c => {
    const v = c.value;
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (typeof v === 'object') return v.result instanceof Date ? v.result.toISOString().slice(0, 10) : v.result ?? v.text ?? (v.richText ? v.richText.map(t => t.text).join('') : JSON.stringify(v));
    return v;
  };
  const all = [];
  ws.eachRow({ includeEmpty: false }, r => { if (all.length <= MAX_ROWS) all.push(Array.from({ length: ws.columnCount }, (_, i) => val(r.getCell(i + 1)))); });
  const g = gridTable(all);
  return { columns: g.columns, rows: g.rows, meta: { sheet: ws.name, sheets, header_row: g.header_row, describing_rows: g.describing_rows } };
}

function uniqueNames(names) {
  const seen = new Map();
  return names.map((n, i) => {
    let s = String(n ?? '').trim() || `column_${i + 1}`;
    const k = seen.get(s) || 0; seen.set(s, k + 1);
    return k ? `${s}_${k + 1}` : s;
  });
}

/** Read any supported file. opts: { sheet, widths } */
export async function readTable(abs, opts = {}) {
  const buf = readFileSync(abs);
  const head = buf.subarray(0, 4096).toString('utf8');
  const format = opts.format || detectFormat(abs, head);
  if (format === 'xls') throw new Error('legacy .xls is not supported; save it as .xlsx or CSV');
  if (format === 'xlsx') return { format, encoding: 'n/a', ...(await readXlsx(buf, opts.sheet)) };
  const { text, encoding } = decode(buf);
  const t = format === 'json' ? readJson(text) : format === 'xml' ? readXml(text) : format === 'delimited' ? readDelimited(text) : readFixedWidth(text, opts.widths);
  return { format, encoding, ...t };
}

/**
 * The sheets of a workbook that hold data of their own, for a workbook with several (each becomes its own file).
 * Left out: sheets already in HDL form (METADATA first, or METADATA| lines), sheets with no data or one column, and a
 * combined sheet that only repeats another sheet's columns next to its HDL (a METADATA column).
 */
export async function dataSheets(abs) {
  const first = await readTable(abs);
  const names = (first.meta?.sheets || []).map(x => x.name);
  if (names.length < 2) return [];
  const out = [];
  for (const name of names) {
    let t; try { t = await readTable(abs, { sheet: name }); } catch { continue; }
    const cols = t.columns.filter(c => !/^Column\d+$/.test(c));
    const hdlFirst = /^metadata$/i.test(String(t.columns[0] ?? '')) || t.rows.slice(0, 3).some(r => /^(METADATA|MERGE)\|/i.test(String(Object.values(r)[0] ?? '')));
    if (hdlFirst || cols.length < 2 || !t.rows.length) continue;
    // Sheets that describe the data rather than hold it: guidance, instructions, read-me, lists of columns and their meaning.
    if (/guid|instruc|read ?me|help|legend|notes?$|about|cover|contents|changelog|version|lookups?$|lov|valid values|sample/i.test(name) || describesColumns(t.columns)) continue;
    out.push({ name, columns: t.columns, rows: t.rows });
  }
  const lower = x => new Set(x.columns.map(c => c.toLowerCase()));
  return out.filter(a => !(a.columns.some(c => /^metadata$/i.test(c)) && out.some(b => b !== a && b.columns.length < a.columns.length && [...lower(b)].every(c => lower(a).has(c)))));
}

/** A table that lists columns and what they mean (Column Name, Data Type, Required...) rather than holding records. */
export function describesColumns(columns) {
  const lc = columns.map(c => String(c).toLowerCase().replace(/[^a-z]/g, ''));
  if (lc.some(c => /^(sheet|sheetname|tab|tabname|worksheet)$/.test(c)) && lc.some(c => /purpose|description|contents|fields|usage/.test(c))) return true;
  return lc.some(c => /^(column|columnname|field|fieldname|attribute|attributename|hdlattribute)$/.test(c))
    && lc.some(c => /description|guidance|comment|mandatory|required|format|notes|meaning|instruction|datatype|templatekey/.test(c));
}
