// Money is stored as integer minor units (pence/cents) to avoid floating-point
// drift when summing. 0.1 + 0.2 !== 0.3, but 10 + 20 === 30.

export const CURRENCIES = ['AUD', 'GBP', 'USD', 'EUR'];

/**
 * Parse user/CSV input into integer minor units.
 * Accepts "1250", "1,250.50", "£12.5", 12.5. Rejects negatives, >2 decimals,
 * scientific notation and anything non-numeric. Returns null when invalid.
 */
export function parseMoney(input) {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return null;
    // Shift via the exponent string ("1.005e2" -> 100.5) rather than x*100 or
    // toFixed, both of which see 1.005 as 1.00499… and round it down.
    const minor = Math.round(Number(`${input}e2`));
    return Number.isSafeInteger(minor) ? minor : null;
  }
  const s = String(input).trim().replace(/[£$€\s]/g, '');
  if (s === '') return null;
  // Allow thousands separators only in valid positions: 1,234,567.89
  if (!/^(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.replace(/,/g, '').split('.');
  const minor = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return Number.isSafeInteger(minor) ? minor : null;
}

const fmtCache = new Map();
export function formatMoney(minor, currency = 'AUD', { compact = false } = {}) {
  if (minor === null || minor === undefined || !Number.isFinite(minor)) return '—';
  const key = `${currency}|${compact}`;
  let f = fmtCache.get(key);
  if (!f) {
    f = new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency,
      currencyDisplay: 'narrowSymbol', // "$" not "A$"
      notation: compact ? 'compact' : 'standard',
      maximumFractionDigits: compact ? 1 : 2,
      minimumFractionDigits: compact ? 0 : 2,
    });
    fmtCache.set(key, f);
  }
  return f.format(minor / 100);
}

/** Minor units -> plain decimal string for inputs/CSV ("1250.50"). */
export function minorToDecimalString(minor) {
  if (!Number.isFinite(minor)) return '';
  const whole = Math.trunc(minor / 100);
  const frac = String(Math.abs(minor % 100)).padStart(2, '0');
  return `${whole}.${frac}`;
}

/**
 * Sum a list of receipt amounts typed as "45 + 60.50 + 25" (or one per line /
 * comma-free spaces). Lets card receipts be entered one by one as they're read
 * off the photos, with the total computed rather than added up by hand.
 * @returns {{total:number, parts:number[]}|null}
 */
export function parseMoneyExpression(input) {
  if (typeof input === 'number') { const m = parseMoney(input); return m === null ? null : { total: m, parts: [m] }; }
  const pieces = String(input ?? '').split(/[+\n]/).map((p) => p.trim()).filter(Boolean);
  if (!pieces.length) return { total: 0, parts: [] };
  const parts = pieces.map(parseMoney);
  if (parts.some((p) => p === null)) return null;
  const total = parts.reduce((a, b) => a + b, 0);
  return Number.isSafeInteger(total) ? { total, parts } : null;
}
