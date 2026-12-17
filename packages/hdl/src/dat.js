// Reads HDL .dat text back: records per component and, for every line, the top-level record it belongs to.
// Used to count what was sent per business object and to tie Oracle's line-level messages to source records.

function split(line) { // pipe-delimited with \| and \\ escapes
  const out = []; let cur = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) { cur += line[++i]; continue; }
    if (ch === '|') { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/**
 * Returns { object (first component name, null for an empty file), roots: [unique ssid], rootOf: Map(ssid → root ssid), lines }.
 * A child line's parent is its '...(SourceSystemId)' column; our layouts have exactly one per child component.
 * SourceSystemIds are unique per component only, so when two components share an id the first one wins in rootOf.
 */
export function readDat(text) {
  const meta = new Map(), rootOf = new Map(), roots = new Set(), lines = [];
  let first = null;
  text.split(/\r?\n/).forEach((raw, k) => {
    if (!raw.trim()) return;
    const f = split(raw);
    if (f[0] === 'METADATA') { meta.set(f[1], f.slice(2)); if (!first) first = f[1]; return; }
    if (f[0] !== 'MERGE' && f[0] !== 'DELETE') return;
    const cols = meta.get(f[1]); if (!cols) throw new Error(`line ${k + 1}: ${f[1]} has no METADATA line`);
    const rec = Object.fromEntries(cols.map((c, i) => [c, f[i + 2]]));
    // Lines written with Oracle's user keys (template objects without a mapped SourceSystemId) are named by their
    // first value and line number, so each still counts as one record.
    const ssid = rec.SourceSystemId ?? (cols.includes('SourceSystemId') ? null : `${f[2] ?? ''} (line ${k + 1})`);
    let root = ssid;
    if (f[1] === first) roots.add(ssid); // a repeated MERGE of one record counts once
    else {
      const parentCol = cols.find(c => /\(SourceSystemId\)$/.test(c));
      const parent = parentCol ? rec[parentCol] : null;
      root = parent != null ? rootOf.get(parent) ?? parent : ssid;
    }
    if (!rootOf.has(ssid)) rootOf.set(ssid, root);
    lines.push({ line: k + 1, component: f[1], ssid });
  });
  return { object: first, roots: [...roots], rootOf, lines };
}
