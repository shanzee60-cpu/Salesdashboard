// RFC 4180 CSV parsing/serialisation with the edge cases real exports have:
// UTF-8 BOM, CRLF, quoted fields containing commas/newlines/escaped quotes,
// blank trailing lines — plus spreadsheet formula-injection protection on export.

export function parseCSV(text) {
  if (typeof text !== 'string') return [];
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"' && field === '') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== ''));
}

const DANGEROUS = /^[=+\-@\t\r]/;

function escapeCell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  // Neutralise formula injection (=HYPERLINK(...), +cmd, @SUM) when opened in Excel/Sheets.
  // Plain negative numbers are safe and left alone.
  if (DANGEROUS.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCSV(rows) {
  return rows.map((r) => r.map(escapeCell).join(',')).join('\r\n') + '\r\n';
}

const HEADER_ALIASES = {
  id: ['id', 'deal id', 'record id', 'lead id'],
  customer: ['customer', 'client', 'account', 'company', 'name'],
  rep: ['rep', 'owner', 'salesperson', 'sales rep', 'agent'],
  source: ['source', 'channel', 'lead source'],
  createdAt: ['created_at', 'createdat', 'created', 'date', 'lead date', 'created date'],
  status: ['status', 'stage', 'outcome'],
  value: ['value', 'amount', 'deal value', 'revenue'],
  closedAt: ['closed_at', 'closedat', 'closed', 'close date', 'closed date'],
  updatedAt: ['updated_at', 'updatedat', 'updated', 'modified'],
};

/** Map header row to canonical field names. Unknown columns are ignored. */
export function mapHeaders(header) {
  const map = {};
  header.forEach((h, i) => {
    const norm = h.trim().toLowerCase().replace(/\s+/g, ' ');
    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
      if (aliases.includes(norm) && !(field in map)) map[field] = i;
    }
  });
  return map;
}

export function rowsToObjects(rows) {
  if (!rows.length) return { objects: [], missing: ['createdAt', 'status'] };
  const map = mapHeaders(rows[0]);
  const missing = ['createdAt', 'status'].filter((f) => !(f in map));
  const objects = rows.slice(1).map((r, idx) => {
    const o = { _row: idx + 2 }; // 1-based, accounting for header
    for (const [field, i] of Object.entries(map)) o[field] = (r[i] ?? '').trim();
    return o;
  });
  return { objects, missing };
}
