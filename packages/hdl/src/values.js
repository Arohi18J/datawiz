// Value parsing for HDL: calendar-checked dates in many legacy formats, numbers, emails, HDL escaping.
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

// EXCEL_SERIAL is parsed on request only; profiles type serials as integers, so a person must say a column holds them.
export const DATE_FORMATS = ['YYYY-MM-DD', 'YYYY/MM/DD', 'YYYYMMDD', 'DD/MM/YYYY', 'MM/DD/YYYY', 'DD-Mon-YYYY', 'EXCEL_SERIAL'];

/** Map a files-mcp profile type/date_format to a parse format. */
export function formatFromProfile(p) {
  if (!p) return null;
  if (p.date_format === 'DD/MM/YYYY' || p.date_format === 'MM/DD/YYYY') return p.date_format;
  if (p.inferred_type === 'date:YYYY-MM-DD') return 'YYYY-MM-DD';
  if (p.inferred_type === 'date:YYYY/MM/DD') return 'YYYY/MM/DD';
  if (p.inferred_type === 'date:YYYYMMDD') return 'YYYYMMDD';
  if (p.inferred_type === 'date:DD-Mon-YYYY') return 'DD-Mon-YYYY';
  if (p.inferred_type === 'date:slash') return null; // ambiguous or mixed: a person decides
  return null;
}

function valid(y, m, d) {
  if (!(y >= 1900 && y <= 2100 && m >= 1 && m <= 12 && d >= 1)) return false;
  const dim = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  return d <= dim;
}

/** Parse a date string in the given format; returns {y,m,d} or null if it does not parse or is not a real date. */
export function parseDate(value, fmt) {
  if (value == null) return null;
  const v = String(value).trim();
  let y, m, d, x;
  switch (fmt) {
    case 'YYYY-MM-DD': x = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/); if (x) [y, m, d] = [+x[1], +x[2], +x[3]]; break;
    case 'YYYY/MM/DD': x = v.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/); if (x) [y, m, d] = [+x[1], +x[2], +x[3]]; break;
    case 'YYYYMMDD': x = v.match(/^(\d{4})(\d{2})(\d{2})$/); if (x) [y, m, d] = [+x[1], +x[2], +x[3]]; break;
    case 'DD/MM/YYYY': x = v.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/); if (x) [d, m, y] = [+x[1], +x[2], +x[3]]; break;
    case 'MM/DD/YYYY': x = v.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/); if (x) [m, d, y] = [+x[1], +x[2], +x[3]]; break;
    case 'DD-Mon-YYYY': x = v.match(/^(\d{1,2})[- ]([a-z]{3})[a-z]*[- ](\d{2,4})$/i); if (x) { d = +x[1]; m = MON[x[2].toLowerCase()]; y = +x[3] < 100 ? 2000 + +x[3] - (+x[3] > 50 ? 100 : 0) : +x[3]; } break;
    case 'EXCEL_SERIAL': if (/^\d{4,5}$/.test(v)) { const t = new Date(Date.UTC(1899, 11, 30) + +v * 86400000); [y, m, d] = [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()]; } break;
    default: return null;
  }
  return valid(y, m, d) ? { y, m, d } : null;
}

/** Write a parsed date back in a legacy format (used when a fix edits a cell in its source column). */
export function formatDate(p, fmt) {
  const dd = String(p.d).padStart(2, '0'), mm = String(p.m).padStart(2, '0');
  return { 'DD/MM/YYYY': `${dd}/${mm}/${p.y}`, 'MM/DD/YYYY': `${mm}/${dd}/${p.y}`, 'YYYY/MM/DD': `${p.y}/${mm}/${dd}`, YYYYMMDD: `${p.y}${mm}${dd}`,
    'DD-Mon-YYYY': `${dd}-${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][p.m - 1]}-${p.y}` }[fmt] ?? `${p.y}-${mm}-${dd}`;
}

export const toHdlDate = p => (p ? `${p.y}/${String(p.m).padStart(2, '0')}/${String(p.d).padStart(2, '0')}` : null);
export const dateKey = p => (p ? p.y * 10000 + p.m * 100 + p.d : null);

/**
 * Numbers in US (1,234.56) or European (1.234,56 / 1234,56) notation; anything else is not a number.
 * A lone comma with exactly three digits after it (1,234) is read as a thousands separator.
 */
export function parseNumber(value) {
  if (value == null) return null;
  let v = String(value).trim().replace(/[$€£₹\s]/g, '').replace(/^(USD|EUR|GBP|INR)/i, '');
  const sign = /^[+-]/.test(v) ? (v[0] === '-' ? -1 : 1) : 1; v = v.replace(/^[+-]/, '');
  let n = null;
  if (/^\d+(\.\d+)?$/.test(v)) n = Number(v);
  else if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(v)) n = Number(v.replace(/,/g, ''));
  else if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(v)) n = Number(v.replace(/\./g, '').replace(',', '.'));
  else if (/^\d+,\d+$/.test(v)) n = Number(v.replace(',', '.'));
  return n == null ? null : sign * n;
}

/**
 * A number with a unit after it, as people write working hours: "45 W", "40 hrs/week", "37.5 hours per week", "8 D".
 * Returns { n, frequency } where frequency is Oracle's code (D day, W week, M month, Y year) when the unit says one.
 */
export function parseQuantity(value) {
  if (value == null) return null;
  const n = parseNumber(value); if (n != null) return { n, frequency: null };
  const m = /^\s*([+-]?[\d.,]+)\s*(?:h|hr|hrs|hour|hours)?\s*(?:\/|per|a|an|every)?\s*([A-Za-z]+)?\s*$/i.exec(String(value));
  if (!m) return null;
  const num = parseNumber(m[1]); if (num == null) return null;
  const u = (m[2] || '').toLowerCase();
  const frequency = !u || /^(h|hr|hrs|hours?)$/.test(u) ? null : /^(d|day|days|daily)$/.test(u) ? 'D' : /^(w|wk|wks|week|weeks|weekly)$/.test(u) ? 'W'
    : /^(m|mon|month|months|monthly)$/.test(u) ? 'M' : /^(y|yr|yrs|year|years|yearly|annual|annually)$/.test(u) ? 'Y' : undefined;
  return frequency === undefined ? null : { n: num, frequency };
}

export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Escape a value for an HDL .dat line (pipe-delimited). */
export const hdlEscape = v => (v == null ? '' : String(v).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' '));
