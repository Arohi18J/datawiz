// Applies approved fixes to a legacy table and returns a corrected copy. The original is never changed.
// Row indexes in fix specs refer to the original table; cell edits apply first and exclusions last.
import { parseDate, EMAIL } from './values.js';

const iso = p => `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;

/**
 * fixes: [{ code, fix }] where fix is a spec from validate() or a manual edit:
 *   value_map {column,map} | date_format {column,from} | email_clean {column} | truncate {column,max} | mask {column,keep_last}
 *   trim {columns} | fill_blank {column,value} | add_column {column,value} | exclude_rows {rows} | cell_edits {edits:[{row,column,value}]} | reencode | none
 * Returns { table, log: [{ code, type, changed }], date_columns: { column: 'YYYY-MM-DD' } }
 */
export function applyFixes(table, fixes) {
  const rows = table.rows.map(r => ({ ...r }));
  const cols = [...table.columns];
  const log = [], excluded = new Set(), dateCols = {};
  const need = c => { if (!cols.includes(c)) throw new Error(`fix refers to unknown column ${c}`); };
  const ordered = [...fixes].sort((a, b) => (a.fix.type === 'exclude_rows') - (b.fix.type === 'exclude_rows'));
  for (const { code, fix } of ordered) {
    let changed = 0;
    const each = (c, fn) => { need(c); rows.forEach(r => { const v = r[c]; const n = fn(v); if (n !== v) { r[c] = n; changed++; } }); };
    switch (fix.type) {
      case 'value_map': each(fix.column, v => (v != null && Object.hasOwn(fix.map, v.trim()) ? fix.map[v.trim()] : v)); break;
      case 'add_column':
        if (cols.includes(fix.column)) throw new Error(`fix ${code}: column ${fix.column} already exists`);
        cols.push(fix.column); rows.forEach(r => { r[fix.column] = fix.value; changed++; }); break;
      case 'date_format': each(fix.column, v => { const p = v == null ? null : parseDate(v, fix.from); return p ? iso(p) : v; }); dateCols[fix.column] = 'YYYY-MM-DD'; break;
      case 'email_clean': each(fix.column, v => (v == null ? v : EMAIL.test(v.trim()) ? v.trim().toLowerCase() : null)); break;
      case 'truncate': each(fix.column, v => (v != null && v.length > fix.max ? v.slice(0, fix.max) : v)); break;
      case 'mask': each(fix.column, v => { if (v == null) return v; const k = fix.keep_last ?? 4, head = v.slice(0, -k).replace(/[0-9A-Za-z]/g, 'X'); return head + v.slice(-k); }); break;
      case 'trim': for (const c of fix.columns) each(c, v => (v == null ? v : v.trim() || null)); break;
      case 'fill_blank': each(fix.column, v => (v == null ? fix.value : v)); break;
      case 'cell_edits':
        for (const e of fix.edits) {
          // A person may give a value for a field the file has no column for: the column is added (blank elsewhere).
          if (!cols.includes(e.column)) {
            if (!/^[A-Za-z][\w ()-]{0,80}$/.test(e.column)) throw new Error(`fix ${code}: ${e.column} cannot be a column name`);
            cols.push(e.column); rows.forEach(r => { if (!(e.column in r)) r[e.column] = null; });
          }
          if (!rows[e.row]) throw new Error(`fix ${code}: row ${e.row} out of range`);
          const nv = e.value === '' ? null : e.value; if (rows[e.row][e.column] !== nv) { rows[e.row][e.column] = nv; changed++; }
        }
        for (const i of fix.exclude || []) if (!excluded.has(i) && rows[i]) { excluded.add(i); changed++; }
        break;
      case 'exclude_rows': for (const i of fix.rows) if (!excluded.has(i) && rows[i]) { excluded.add(i); changed++; } break;
      case 'reencode': case 'none': break;
      default: throw new Error(`unknown fix type ${fix.type}`);
    }
    log.push({ code, type: fix.type, changed });
  }
  return { table: { ...table, columns: cols, encoding: 'utf-8', rows: rows.filter((_, i) => !excluded.has(i)) }, log, date_columns: dateCols, excluded_rows: excluded.size };
}

/** Write a table as RFC 4180 CSV (UTF-8). */
export function toCsv(table) {
  const cell = v => (v == null ? '' : /[",\r\n]/.test(v) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return [table.columns.map(cell).join(','), ...table.rows.map(r => table.columns.map(c => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}
