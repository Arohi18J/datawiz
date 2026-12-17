// Column profiling: types, date formats, keys, duplicates, PII class and HDL-relevant hints.
// Output is statistics only; values appear only as top_values for low-cardinality, non-PII columns.
const DISTINCT_CAP = 200_000;

const RX = {
  integer: /^[+-]?\d+$/,
  decimal: /^[+-]?(\d{1,3}(,\d{3})+|\d+)?\.\d+$|^[+-]?\d{1,3}(,\d{3})+$/,
  iso: /^(\d{4})-(\d{2})-(\d{2})([T ].*)?$/,
  ymdSlash: /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/,
  ymdCompact: /^(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/,
  slash: /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/,
  mon: /^\d{1,2}[- ](jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[- ]\d{2,4}$/i,
  bool: /^(y|n|yes|no|true|false|t|f|0|1)$/i,
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  emailish: /@/,
  ssn: /^\d{3}-?\d{2}-?\d{4}$/,
  iban: /^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/,
  phone: /^\+?[\d\s().-]{7,20}$/
};

const PII_BY_NAME = [
  ['national_id', /(^|_)(ssn|nid|national_?id|nin|aadhaa?r|pan_?(no|num|number)?|sin|tax_?id|tin|ni_?number|passport(_?no)?)($|_)|nationalidentifier/i],
  ['dob', /birth_?(date|dt|day)|(^|_)dob($|_)|date_?of_?birth/i],
  ['email', /e-?mail/i],
  ['phone', /phone|mobile|(^|_)(tel|cell)($|_)/i],
  ['bank_account', /iban|account_?(no|num|number)|bank_?acc|routing|sort_?code|(^|_)acct|swift|bic($|_)/i],
  ['salary', /^(?!.*grade).*(salary|annual_?rt|pay_?rate|comp(ensation)?_?amt|wage|bonus)/i],
  ['name', /(^|_)(first|last|middle|given|family|sur|full|preferred|maiden|known_?as)_?(nm|name)$|^(first|last|full)name$|^[fl]_?name$|holder|beneficiary/i],
  ['address', /address|street|addr_?line|(^|_)addr($|_)/i]
];


function classifyDate(vals) {
  let dm = 0, md = 0, amb = 0, other = 0;
  for (const v of vals) {
    const m = v.match(RX.slash);
    if (!m) { other++; continue; }
    const a = +m[1], b = +m[2];
    if (a > 12 && b <= 12) dm++; else if (b > 12 && a <= 12) md++; else if (a !== b) amb++;
  }
  const format = dm && !md ? 'DD/MM/YYYY' : md && !dm ? 'MM/DD/YYYY' : dm && md ? 'mixed DD/MM and MM/DD' : 'ambiguous (DD/MM or MM/DD)';
  return { format, evidence: { day_first: dm, month_first: md, ambiguous: amb } };
}

function typeOf(v) {
  if (RX.integer.test(v)) return RX.ymdCompact.test(v) ? 'date:YYYYMMDD' : 'integer';
  if (RX.decimal.test(v)) return 'decimal';
  if (RX.iso.test(v)) return 'date:YYYY-MM-DD';
  if (RX.ymdSlash.test(v)) return 'date:YYYY/MM/DD';
  if (RX.slash.test(v)) return 'date:slash';
  if (RX.mon.test(v)) return 'date:DD-Mon-YYYY';
  if (RX.email.test(v.trim())) return 'email';
  return 'text';
}

export function profileColumn(name, values, rowCount) {
  const nonNull = values.filter(v => v !== null);
  const distinct = new Map();
  let capped = false, lead = 0, pipes = 0, newlines = 0, minLen = Infinity, maxLen = 0;
  for (const v of nonNull) {
    if (distinct.size < DISTINCT_CAP || distinct.has(v)) distinct.set(v, (distinct.get(v) || 0) + 1); else capped = true;
    if (v !== v.trim()) lead++;
    if (v.includes('|')) pipes++;
    if (/[\r\n]/.test(v)) newlines++;
    minLen = Math.min(minLen, v.length); maxLen = Math.max(maxLen, v.length);
  }
  // Type: the type that covers at least 95% of non-null values (integer counts as decimal).
  const tc = {};
  for (const v of nonNull) { const t = typeOf(v.trim()); tc[t] = (tc[t] || 0) + 1; }
  if (tc.integer && tc.decimal) { tc.decimal += tc.integer; }
  const n = nonNull.length || 1;
  let type = 'text';
  for (const t of ['integer', 'decimal', 'date:YYYY-MM-DD', 'date:YYYY/MM/DD', 'date:YYYYMMDD', 'date:slash', 'date:DD-Mon-YYYY', 'email'])
    if ((tc[t] || 0) / n >= 0.95) { type = t; break; }
  if (type === 'text' && (tc.email || 0) / n >= 0.5) type = 'email (with invalid values)';
  const prof = {
    name, inferred_type: type, row_count: rowCount, non_null: nonNull.length,
    null_pct: rowCount ? +(100 * (rowCount - nonNull.length) / rowCount).toFixed(2) : 0,
    distinct_count: distinct.size, distinct_capped: capped,
    min_length: nonNull.length ? minLen : 0, max_length: maxLen,
    is_key: nonNull.length === rowCount && rowCount > 0 && distinct.size === rowCount,
    hints: []
  };
  if (type === 'date:slash') {
    const d = classifyDate(nonNull.map(v => v.trim()));
    prof.date_format = d.format; prof.date_evidence = d.evidence;
    if (d.evidence.ambiguous) prof.hints.push(`${d.evidence.ambiguous} dates could be read either way (DD/MM vs MM/DD)`);
  } else if (type.startsWith('date:')) prof.date_format = type.slice(5);
  // Near-unique columns: report duplicates (likely a key with data errors).
  if (!prof.is_key && nonNull.length && distinct.size / nonNull.length >= 0.97 && distinct.size < nonNull.length) {
    const dups = [...distinct].filter(([, c]) => c > 1);
    prof.duplicate_values = dups.length; prof.key_with_duplicates = true;
  }
  prof.pii_class = piiClass(name, nonNull);
  // Numbers written with a unit after them ("45 W", "37.5 hours per week"): no values kept, only that they look so.
  if (nonNull.length && nonNull.every(v => /^\s*\d[\d.,]*\s*(?:h|hrs?|hours?)?\s*(?:\/|per|a|an|every)?\s*[A-Za-z]{1,8}\s*$/i.test(String(v)))) prof.number_with_unit = true;
  // Value counts only for code-like columns: few distinct values that repeat (e.g. SEX, CURRENCY), never PII.
  if (!prof.pii_class && nonNull.length && distinct.size <= 20 && maxLen <= 30 && distinct.size <= nonNull.length / 2) prof.top_values = [...distinct].sort((a, b) => b[1] - a[1]).map(([value, count]) => ({ value, count }));
  if (lead) prof.hints.push(`${lead} values have leading or trailing spaces`);
  if (pipes) prof.hints.push(`${pipes} values contain "|" (HDL delimiter; needs escaping)`);
  if (newlines) prof.hints.push(`${newlines} values contain line breaks`);
  if (type.startsWith('email')) {
    const bad = nonNull.filter(v => !RX.email.test(v.trim())).length, upper = nonNull.filter(v => v !== v.toLowerCase()).length;
    if (bad) prof.hints.push(`${bad} values are not valid email addresses`);
    if (upper) prof.hints.push(`${upper} emails have upper-case letters`);
  }
  if (prof.null_pct > 0 && prof.null_pct < 5) prof.hints.push(`${rowCount - nonNull.length} rows are blank`);
  return { profile: prof, distinctSet: distinct };
}

export function piiClass(name, vals) {
  for (const [cls, rx] of PII_BY_NAME) if (rx.test(name)) return cls;
  const s = vals.slice(0, 200).map(v => v.trim());
  if (!s.length) return null;
  const share = rx => s.filter(v => rx.test(v)).length / s.length;
  if (share(RX.ssn) > 0.9 && s.some(v => v.includes('-'))) return 'national_id';
  if (share(/^\d{4}\s?\d{4}\s?\d{4}$/) > 0.9) return 'national_id';          // 12-digit national ids
  if (share(/^[A-Z]{5}\d{4}[A-Z]$/) > 0.9) return 'national_id';                  // tax ids of the PAN shape
  if (share(RX.iban) > 0.9) return 'bank_account';
  if (share(RX.email) > 0.8) return 'email';
  return null;
}

/** Profile every column of a table returned by readTable. Keeps distinct sets for relationship inference. */
export function profileTable(table) {
  const cols = table.columns.map(c => profileColumn(c, table.rows.map(r => r[c] ?? null), table.rows.length));
  return { profiles: cols.map(c => c.profile), sets: Object.fromEntries(cols.map(c => [c.profile.name, c.distinctSet])) };
}

/** Mask a value for display to the model, by PII class. */
export function mask(value, cls) {
  if (value === null || !cls) return value;
  const v = String(value);
  switch (cls) {
    case 'email': { const [u, d] = v.trim().split('@'); return `${(u || '')[0] || ''}***@${d ?? ''}`; }
    case 'dob': { const y = v.match(/(19|20)\d{2}/); return y ? `****-${y[0]}` : '****'; }
    case 'name': return `${v[0]}***`;
    case 'salary': return '#####';
    case 'address': return '*** (address)';
    default: return v.length > 4 ? `${'*'.repeat(Math.min(8, v.length - 4))}${v.slice(-4)}` : '****';
  }
}
