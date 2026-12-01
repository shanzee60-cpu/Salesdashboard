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

  // "BATCH NO" is printed on every Smartpay receipt, so it does not mean a settlement report
  const isSettlement = /SETTLEMENT|SUMMARY|BATCH TOTALS?\b|TOTALS REPORT|SHIFT TOTALS|DAILY TOTALS|END OF DAY/.test(upper);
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

// ---------------------------------------------------------------- receipts side by side: find each paper strip (pure; unit tested)
/**
 * profile[x] = share of bright (paper) pixels in column x of a small greyscale copy.
 * Receipts are bright strips; the gaps between them dip. Returns [start, end) ranges, one per receipt.
 */
export function receiptColumns(profile, { dip = 0.8, minWidth = 0.08 } = {}) {
  const n = profile.length; if (!n) return [];
  const sm = profile.map((_, i) => { let t = 0; let c = 0; for (let j = -2; j <= 2; j++) if (profile[i + j] != null) { t += profile[i + j]; c++; } return t / c; });
  const win = Math.max(2, Math.round(n * 0.06)); const isDip = [];
  for (let x = 0; x < n; x++) {
    let L = 0; let R = 0;
    for (let j = Math.max(0, x - win); j < x; j++) L = Math.max(L, sm[j]);
    for (let j = x + 1; j <= Math.min(n - 1, x + win); j++) R = Math.max(R, sm[j]);
    isDip.push(sm[x] < dip * Math.min(L, R));
  }
  const cuts = [];
  for (let x = 0; x < n;) { if (!isDip[x]) { x++; continue; } let y = x; let m = x; while (y < n && isDip[y]) { if (sm[y] < sm[m]) m = y; y++; } cuts.push(m); x = y; }
  let lo = 0; while (lo < n && sm[lo] < 0.12) lo++;
  let hi = n - 1; while (hi > 0 && sm[hi] < 0.12) hi--;
  const edges = [lo, ...cuts.filter((c) => c > lo && c < hi), hi];
  const segs = [];
  for (let i = 0; i + 1 < edges.length; i++) segs.push([edges[i], edges[i + 1]]);
  return segs.filter(([a, b]) => b - a >= n * minWidth && sm.slice(a, b).reduce((t, v) => t + v, 0) / (b - a) > 0.25);
}

// ---------------------------------------------------------------- several receipts in one photo (pure; unit tested)
const SKIP = /SUB\s?TOTAL|TIP|CASH ?OUT|SURCHARGE|BALANCE|CHANGE|TAX|GST|DISCOUNT/i;
const KEYED = /\b(TOTAL|PURCHASE|AMOUNT|AMT|SALE|AUD)\b/i;
const END = /APPROVED|ACCEPTED|DECLINED|CANCELLED|CUSTOMER COPY|MERCHANT COPY|CARDHOLDER COPY|THANK ?YOU|PLEASE RETAIN|RETAIN THIS/i;
const amountsIn = (line) => [...line.matchAll(MONEY)].map((m) => Number(m[2].replace(/,/g, '')) * 100 + Number(m[3])).filter((c) => c > 0 && c < 1000000);

/**
 * Split OCR output of a photo holding several EFTPOS receipts into one amount per receipt.
 * `blocks` are the reader's layout blocks (each a list of lines); when absent, the text is one block.
 * A receipt is a run of lines up to an APPROVED / COPY / THANK YOU line. Its amount is the TOTAL line
 * (which includes any surcharge), otherwise its single PURCHASE/AMOUNT figure. Nothing is guessed:
 * a receipt with no clear total, or without "approved", marks the photo as needing a check.
 */
export function parseReceiptsPhoto({ text = '', blocks = null } = {}) {
  const groups = (blocks && blocks.length ? blocks : [String(text).split(/\r?\n/)]).map((b) => b.map((l) => String(l).trim()).filter(Boolean));
  const units = [];
  const fresh = () => ({ lines: [], total: [], keyed: [], extra: [], approved: false, declined: false, refund: false, ref: null });
  let cur = fresh();
  const close = () => { if (cur.keyed.length || cur.total.length) units.push(cur); cur = fresh(); };
  for (const g0 of groups) {
    // PaddleOCR sometimes splits "PURCHASE" and "$100.00" onto separate lines: join them back
    const g = [];
    for (const line of g0) {
      const prev = g[g.length - 1];
      if (prev && /^(AUD\s*)?\$?\s?\d[\d,]*[.,]\d{2}$/i.test(line) && KEYED.test(prev) && !amountsIn(prev).length) g[g.length - 1] = `${prev} ${line}`;
      else g.push(line);
    }
    for (const line of g) {
      const amts = amountsIn(line);
      const keyedLine = amts.length && KEYED.test(line) && !SKIP.test(line);
      // a second sale starting before this one was closed off: start a new receipt
      if (keyedLine && cur.approved && (cur.keyed.length || cur.total.length)) close();
      cur.lines.push(line);
      if (keyedLine) { if (/\bTOTAL\b/i.test(line)) cur.total.push(...amts); else cur.keyed.push(...amts); }
      else if (amts.length && /SURCHARGE|\bTIP\b|GRATUITY|CASH ?OUT/i.test(line)) cur.extra.push(...amts);
      if (/APPROVED|ACCEPTED|TRANSACTION SUCCESSFUL/i.test(line)) cur.approved = true;
      if (/DECLINED|CANCELLED|NOT APPROVED/i.test(line)) cur.declined = true;
      if (/\bREFUND\b|\bRETURN\b/i.test(line)) cur.refund = true;
      const ref = line.match(/\b(?:REF(?:ERENCE)?|RRN|TXN(?: ?ID)?|INV(?:OICE)?)\b[\s#:.-]*([A-Z0-9-]{4,})/i);
      if (ref) cur.ref = ref[1].toUpperCase();
      if (END.test(line) && (cur.keyed.length || cur.total.length)) {
        // let a trailing "APPROVED"-style line pair with what came before, then end the receipt
        if (!/COPY|THANK|RETAIN/i.test(line)) continue;
        close();
      }
    }
    close();
  }
  // merge units that are the same receipt seen twice (same reference)
  const seen = new Set(); const receipts = [];
  for (const u of units) {
    const totals = [...new Set(u.total)]; const keyed = [...new Set(u.keyed)];
    let amount = null; let unclear = false;
    const extra = [...new Set(u.extra)].reduce((t, c) => t + c, 0);
    if (totals.length === 1 && keyed.length === 1) {
      // PURCHASE (+ surcharge/tip) must equal TOTAL. The large TOTAL print is the one OCR misreads most,
      // so when they disagree we keep PURCHASE + extras and ask for a check.
      const expected = keyed[0] + extra;
      amount = expected; unclear = expected !== totals[0];
    } else if (totals.length === 1) amount = totals[0];
    else if (totals.length > 1) { amount = Math.max(...totals); unclear = true; }
    else if (keyed.length === 1) amount = keyed[0];
    else if (keyed.length > 1) { amount = Math.max(...keyed); unclear = true; }
    if (u.ref && seen.has(u.ref)) continue;
    if (u.ref) seen.add(u.ref);
    receipts.push({ amount_cents: amount, refund: u.refund, approved: u.approved, declined: u.declined, txn_ref: u.ref,
      clear: amount !== null && !unclear && u.approved && !u.declined });
  }
  const counted = receipts.filter((r) => !r.declined && r.amount_cents);
  const total = counted.reduce((t, r) => t + (r.refund ? -r.amount_cents : r.amount_cents), 0);
  const uncertain = !receipts.length || receipts.some((r) => !r.clear && !r.declined);
  return {
    multi: true, receipts, amount_cents: receipts.length ? total : null, kind: receipts.length ? 'transaction' : 'unknown',
    uncertain, is_refund: false, txn_ref: null, provider: null,
    notes: [
      !receipts.length ? 'No receipt totals found in the photo. Type them in.' : null,
      receipts.some((r) => r.declined) ? 'A declined receipt was left out.' : null,
      receipts.some((r) => !r.clear && !r.declined) ? 'Some amounts could not be read for sure. Check them.' : null,
    ].filter(Boolean),
  };
}

/** Cut a photo into one image per receipt strip (browser). Falls back to the whole photo. */
async function receiptCrops(file) {
  const bmp = await createImageBitmap(file);
  const W = 800; const H = Math.round((bmp.height * W) / bmp.width);
  const small = document.createElement('canvas'); small.width = W; small.height = H;
  const sctx = small.getContext('2d', { willReadFrequently: true }); sctx.drawImage(bmp, 0, 0, W, H);
  const px = sctx.getImageData(0, 0, W, H).data; const y0 = Math.floor(H * 0.25); const prof = [];
  for (let x = 0; x < W; x++) { let b = 0; for (let y = y0; y < H; y++) { const i = (y * W + x) * 4; if (0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2] > 170) b++; } prof.push(b / (H - y0)); }
  const cols = receiptColumns(prof);
  const ranges = cols.length >= 2 ? cols : [[0, W]];
  const sx = bmp.width / W; const out = [];
  for (const [a, b] of ranges) {
    const left = Math.max(0, Math.round((a - 4) * sx)); const width = Math.min(bmp.width - left, Math.round((b - a + 8) * sx));
    const top = 0; const height = bmp.height;
    const scale = Math.min(1, 1600 / Math.max(width, height));
    const c = document.createElement('canvas'); c.width = Math.round(width * scale); c.height = Math.round(height * scale);
    c.getContext('2d', { willReadFrequently: true }).drawImage(bmp, left, top, width, height, 0, 0, c.width, c.height);
    out.push(c);
  }
  return out;
}

const toBlob = (canvas) => { const c = document.createElement('canvas'); c.width = canvas.width * 2; c.height = canvas.height * 2;
  const ctx = c.getContext('2d'); ctx.filter = 'grayscale(1) contrast(1.4)'; ctx.drawImage(canvas, 0, 0, c.width, c.height);
  return new Promise((res) => c.toBlob(res, 'image/png')); };

/**
 * Free, on-device reading: PaddleOCR on each receipt strip (accurate on dot-printed receipts).
 * Resolves null if PaddleOCR can't load, so the caller can fall back.
 */
export let lastReaderError = null;
export async function readReceiptPaddle(file) {
  lastReaderError = null;
  try {
    const { paddleRead } = await import('./paddle.js');
    const crops = await receiptCrops(file);
    const blocks = await paddleRead(crops);
    const text = blocks.map((b) => b.join('\n')).join('\n\n');
    const multi = parseReceiptsPhoto({ text, blocks });
    const single = parseReceiptText(text);
    const extraction = multi.receipts.length <= 1 && (single.kind === 'settlement' || !multi.receipts.length) ? single : { ...multi, source: 'paddle' };
    return { text, confidence: null, extraction: { ...extraction, reader: 'paddle' } };
  } catch (e) { lastReaderError = String(e?.message || e || 'unknown').slice(0, 300); return null; }
}

/**
 * Runs OCR on the device on a photo that may hold several receipts. Resolves null (never throws) when OCR is unavailable.
 * Uses the reader's layout blocks so receipts lying side by side are not mixed line by line.
 */
export async function readReceipt(blob, { timeoutMs = 90000 } = {}) {
  let worker = null;
  try {
    const T = await loadTesseract();
    const job = (async () => {
      worker = await T.createWorker('eng');
      await worker.setParameters({ tessedit_pageseg_mode: '4', preserve_interword_spaces: '1' });
      // one strip per receipt, so lines from neighbouring receipts are never mixed
      const crops = await receiptCrops(blob).then((cs) => Promise.all(cs.map(toBlob))).catch(() => [blob]);
      const texts = []; let conf = 0;
      for (const crop of crops) { const r = await worker.recognize(crop); texts.push(r.data.text || ''); conf += r.data.confidence || 0; }
      return { texts, confidence: conf / crops.length };
    })();
    const res = await Promise.race([job, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs))]);
    const text = res.texts.join('\n\n'); const data = { confidence: res.confidence };
    const blocks = res.texts.map((t) => t.split(/\r?\n/));
    const multi = parseReceiptsPhoto({ text, blocks });
    // one clean receipt reads better with the single-receipt rules (keeps provider, date, settlement detection)
    const single = parseReceiptText(text);
    const extraction = multi.receipts.length <= 1 && (single.kind === 'settlement' || !multi.receipts.length) ? single : multi;
    return { text, confidence: Math.round(data.confidence ?? 0), extraction };
  } catch {
    return null;
  } finally {
    worker?.terminate?.().catch?.(() => {});
  }
}
