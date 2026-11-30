// Formatting and parsing helpers. Money is always integer cents.

const audFmt = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD', currencyDisplay: 'narrowSymbol' });
export const money = (cents) => (cents === null || cents === undefined || Number.isNaN(cents) ? '—' : audFmt.format(cents / 100));
export const moneyShort = (cents) => (cents % 100 === 0 ? `$${(cents / 100).toLocaleString('en-AU')}` : money(cents));
export const signedMoney = (cents) => (cents > 0 ? `+${money(cents)}` : money(cents));

/** "12.5" / "1,250.50" / "$40" -> cents; null when not a valid non-negative amount (max 2 decimals). */
export function parseMoney(input) {
  const s = String(input ?? '').trim().replace(/[$\s]/g, '');
  if (!/^(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(s)) return null;
  const [w, f = ''] = s.replace(/,/g, '').split('.');
  const c = Number(w) * 100 + Number(f.padEnd(2, '0'));
  return Number.isSafeInteger(c) ? c : null;
}

export const TZ = 'Australia/Sydney';
const keyFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
export const todayKey = (now = new Date()) => keyFmt.format(now);
export function addDays(key, n) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
export const isoDow = (key) => { const [y, m, d] = key.split('-').map(Number); return ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1; };
/** Last day of the working week containing `key` (org week starts on startDow, lasts lengthDays). */
export function periodEnd(key, startDow = 1, lengthDays = 7) {
  const start = addDays(key, -((isoDow(key) - startDow + 7) % 7));
  return addDays(start, lengthDays - 1);
}
export const periodStart = (end, startDow = 1) => addDays(end, -((isoDow(end) - startDow + 7) % 7));

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export function dayLabel(key) { const [, m, d] = key.split('-').map(Number); return `${DAYS[isoDow(key) - 1]} ${d}/${m}`; }
export function longDate(key) { const [y, m, d] = key.split('-').map(Number); return `${DAYS[isoDow(key) - 1]} ${d} ${MONTHS[m - 1]} ${y}`; }
export function invoiceDate(key) { const [y, m, d] = key.split('-').map(Number); return `${MONTHS[m - 1]} ${d}, ${y}`; }
export const timeOf = (iso) => new Intl.DateTimeFormat('en-AU', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(iso));

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
