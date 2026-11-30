// Receipt photos: hashing, compression, OCR and amount extraction.
// OCR is a helper only: nothing it reads is saved until a person confirms it,
// and an unreadable amount is left blank (never guessed).

export async function sha256Hex(blob) {
  const buf = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Downscale to <= maxSide px and re-encode as JPEG (keeps uploads small on mobile data). */
export async function compressImage(file, { maxSide = 1600, quality = 0.82, rotate = 0 } = {}) {
  if (!file.type.startsWith('image/') || file.type === 'image/heic') return file;
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return file;
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const w = Math.round(bitmap.width * scale), h = Math.round(bitmap.height * scale);
  const swap = rotate % 180 !== 0;
  const canvas = document.createElement('canvas');
  canvas.width = swap ? h : w; canvas.height = swap ? w : h;
  const ctx = canvas.getContext('2d');
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((rotate * Math.PI) / 180);
  ctx.drawImage(bitmap, -w / 2, -h / 2, w, h);
  const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', quality));
  return blob || file;
}

// ---------------------------------------------------------------- text -> fields (pure; unit tested)
const MONEY = /(?<![\d.])(-?)\$?\s?(\d{1,3}(?:,\d{3})*|\d+)[.,](\d{2})(?!\d)/g;

/**
 * Pull candidate fields out of OCR text from an EFTPOS / Square / settlement receipt.
 * Returns amounts in cents. `amount_cents` is only set when one total is clearly identified;
 * otherwise it is null and `uncertain` is true, and the person types it.
 */
export function parseReceiptText(text) {
  const raw = String(text || '');
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const upper = raw.toUpperCase();
  const amountsOn = (line) => [...line.matchAll(MONEY)].map((m) => (m[1] === '-' ? -1 : 1) * (Number(m[2].replace(/,/g, '')) * 100 + Number(m[3])));

  const all = lines.flatMap(amountsOn).filter((c) => Math.abs(c) > 0 && Math.abs(c) < 1000000);
  // Prefer amounts on a TOTAL / PURCHASE / AMOUNT line; ignore tip/cashout/surcharge-only lines.
  const keyed = [];
  for (const line of lines) {
    if (/SUB\s?TOTAL|TIP|CASH ?OUT|SURCHARGE|BALANCE|CHANGE/i.test(line)) continue;
    if (/\b(TOTAL|PURCHASE|AMOUNT|AMT|SALE|AUD)\b/i.test(line)) keyed.push(...amountsOn(line));
  }
  const distinctKeyed = [...new Set(keyed.map(Math.abs))];
  let amount = null;
  if (distinctKeyed.length === 1) amount = distinctKeyed[0];
  else if (distinctKeyed.length === 0 && new Set(all.map(Math.abs)).size === 1) amount = Math.abs(all[0]);

  const isSettlement = /SETTLEMENT|SUMMARY|BATCH|TOTALS REPORT|SHIFT TOTALS|DAILY TOTALS|END OF DAY/.test(upper);
  const isRefund = /\bREFUND\b|\bRETURN\b/.test(upper);
  const approved = /APPROVED|ACCEPTED|\b00\b ?APPROVED|TRANSACTION SUCCESSFUL/.test(upper);
  const declined = /DECLINED|CANCELLED|NOT APPROVED|ERROR/.test(upper);
  const provider = (upper.match(/\b(SQUARE|TYRO|COMMBANK|ALBERT|WESTPAC|ANZ|NAB|STRIPE|ZELLER|SMARTPAY|LINKLY|BENDIGO)\b/) || [])[1] || null;
  const refMatch = raw.match(/\b(?:REF(?:ERENCE)?|RRN|TXN(?: ?ID)?|RECEIPT(?: ?NO)?|INV(?:OICE)?)\b[\s#:.-]*([A-Z0-9-]{4,})/i);
  const dateMatch = raw.match(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})\b/);
  const timeMatch = raw.match(/\b([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?\b/);

  let date = null;
  if (dateMatch) {
    const [, d, m, y] = dateMatch;
    const yyyy = y.length === 2 ? `20${y}` : y;
    if (+m >= 1 && +m <= 12 && +d >= 1 && +d <= 31) date = `${yyyy}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  const uncertain = amount === null || distinctKeyed.length > 1 || declined || (!approved && !isSettlement);
  return {
    amount_cents: amount,
    candidates: [...new Set(all.map(Math.abs))].sort((a, b) => b - a).slice(0, 8),
    kind: isSettlement ? 'settlement' : (amount !== null ? 'transaction' : 'unknown'),
    is_refund: isRefund,
    approved, declined, provider,
    txn_ref: refMatch ? refMatch[1].toUpperCase() : null,
    date, time: timeMatch ? `${timeMatch[1].padStart(2, '0')}:${timeMatch[2]}` : null,
    uncertain,
    notes: [
      declined ? 'Receipt says declined/cancelled.' : null,
      distinctKeyed.length > 1 ? 'More than one total on the receipt.' : null,
      amount === null ? 'Could not read the total. Type it in.' : null,
      !approved && !isSettlement ? 'No "approved" found.' : null,
    ].filter(Boolean),
  };
}

// ---------------------------------------------------------------- OCR (lazy, optional)
let tesseractPromise = null;
function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!tesseractPromise) {
    tesseractPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
      s.onload = () => resolve(window.Tesseract);
      s.onerror = () => { tesseractPromise = null; reject(new Error('OCR could not load')); };
      document.head.append(s);
    });
  }
  return tesseractPromise;
}

/** Runs OCR on the device. Resolves null (never throws) when OCR is unavailable. */
export async function readReceipt(blob, { timeoutMs = 45000 } = {}) {
  try {
    const T = await loadTesseract();
    const job = T.recognize(blob, 'eng');
    const res = await Promise.race([job, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs))]);
    const text = res?.data?.text || '';
    return { text, confidence: Math.round(res?.data?.confidence ?? 0), extraction: parseReceiptText(text) };
  } catch {
    return null;
  }
}
