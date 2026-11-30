// Turn a Google Forms "Get pre-filled link" URL into the app's field mapping.
// The admin types a keyword into each question (e.g. DATE, STATION, WW, CARD) before pressing
// "Get link"; each `entry.N=keyword` pair becomes one mapped question. Anything that is not a
// keyword becomes a fixed answer (e.g. a Yes/No choice that is always the same).

const KEYWORDS = [
  [/^(date|day|business[ _]?date|yyyy-mm-dd)$/i, 'business_date'],
  [/^(dd\/mm\/yyyy|date dmy|dmy)$/i, 'business_date_dmy'],
  [/^(name|employee|rep|your name|full name)$/i, 'employee_name'],
  [/^(email|e-mail)$/i, 'employee_email'],
  [/^(station|site|servo|store|location|store name)$/i, 'station_name'],
  [/^(region|area)$/i, 'station_region'],
  [/^(ww|wakawax|waka ?wax|bottles|wax)$/i, 'ww_units'],
  [/^(mf|microfib(re|er)s?|cloths?)$/i, 'mf_units'],
  [/^(card|eftpos|card total)$/i, 'card_total'],
  [/^(cash|cash total)$/i, 'cash_total'],
  [/^(total|taken|actual|total sales|revenue)$/i, 'actual_total'],
  [/^(expected|sales value|product value)$/i, 'expected_total'],
  [/^(over|overs|variance|extras|over\/short)$/i, 'variance'],
  [/^(commission|comm)$/i, 'commission'],
  [/^(handover|handed over|handed)$/i, 'handed_over'],
  [/^(notes?|comments?)$/i, 'notes'],
];

// A date question's pre-filled value is the date itself; any date typed in means "the business date".
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function sourceFor(value) {
  const v = String(value ?? '').trim();
  if (ISO_DATE.test(v)) return 'business_date';
  for (const [re, src] of KEYWORDS) if (re.test(v)) return src;
  return `const:${v}`;
}

/** @returns {{ formUrl: string, fields: {entry: string, label: string, source: string, required: boolean}[] } | null} */
export function parsePrefilledLink(link) {
  let u;
  try { u = new URL(String(link || '').trim()); } catch { return null; }
  if (u.hostname !== 'docs.google.com' || !/\/forms\//.test(u.pathname)) return null;
  const m = u.pathname.match(/^(.*\/forms\/(?:u\/\d+\/)?d\/e\/[A-Za-z0-9_-]+)\//);
  if (!m) return null;
  const formUrl = `https://docs.google.com${m[1].replace(/\/u\/\d+/, '')}/viewform`;
  const seen = new Map();
  for (const [k, v] of u.searchParams) {
    const em = k.match(/^entry\.(\d+)(_sentinel)?$/);
    if (!em || em[2]) continue;
    const entry = `entry.${em[1]}`;
    if (seen.has(entry)) { // checkbox questions repeat the entry: keep all ticked options as one fixed answer
      const f = seen.get(entry); f.source = `const:${f.source.replace(/^const:/, '')}, ${v}`; continue;
    }
    seen.set(entry, { entry, label: v, source: sourceFor(v), required: true });
  }
  if (!seen.size) return null;
  return { formUrl, fields: [...seen.values()] };
}
