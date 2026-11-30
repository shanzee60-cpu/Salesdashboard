// Reads a photo of one or more EFTPOS receipts with Claude and returns one amount per receipt.
// The caller must be signed in; the photo is fetched with the caller's own token, so storage
// policies decide whether they may read it. The Anthropic key lives only in this function's secrets.
import Anthropic from 'npm:@anthropic-ai/sdk@1.14.0';
import { zodOutputFormat } from 'npm:@anthropic-ai/sdk@1.14.0/helpers/zod';
import * as z from 'npm:zod@4.6.7/v4';
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const Receipt = z.object({
  purchase: z.string().nullable().describe('PURCHASE / SALE amount exactly as printed, e.g. "100.00"; null if not printed'),
  surcharge: z.string().nullable().describe('SURCHARGE or card fee amount as printed; null if none'),
  tip: z.string().nullable().describe('TIP / GRATUITY amount as printed; null if none'),
  total: z.string().nullable().describe('TOTAL amount as printed (AUD), e.g. "100.00"; null if unreadable'),
  status: z.enum(['approved', 'declined', 'cancelled', 'unknown']),
  refund: z.boolean().describe('true if this is a REFUND receipt'),
  txn_ref: z.string().nullable().describe('TXN REF value, digits only as printed; null if not readable'),
  time: z.string().nullable().describe('date and time as printed, e.g. "30 Nov 26 10:32"'),
  copy: z.string().nullable().describe('CUSTOMER COPY / MERCHANT COPY / DUPLICATE COPY as printed'),
  legible: z.boolean().describe('false if any amount on this receipt is blurred, cut off or uncertain'),
});
const Result = z.object({
  receipts: z.array(Receipt).describe('one entry per physical receipt visible in the photo, left to right, top to bottom'),
  settlement_report: z.boolean().describe('true if the photo is a settlement / end-of-day totals report rather than sale receipts'),
  notes: z.string().describe('anything that affects the amounts (overlapping receipts, cut-off edges); empty if none'),
});

const PROMPT = `This photo shows card payment (EFTPOS) receipts from a sales rep's day, laid side by side or stacked.
List every separate receipt you can see. For each, copy the amounts exactly as printed: do not calculate, round or guess digits.
If a digit is not clearly readable, set legible to false rather than guessing. Include declined receipts with status "declined".
Ignore anything that is not a receipt (packaging, table, hands).`;

const cents = (s: string | null) => {
  if (!s) return null;
  const m = s.replace(/[^\d.,-]/g, '').replace(/,(?=\d{3}\b)/g, '').replace(',', '.').match(/^-?\d+(\.\d{1,2})?$/);
  return m ? Math.round(Number(m[0]) * 100) : null;
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  const key = Deno.env.get('ANTHROPIC_API_KEY');
  if (!key) return json({ error: 'not_configured' }, 503);
  const auth = req.headers.get('Authorization') || '';
  const { path } = await req.json().catch(() => ({}));
  if (typeof path !== 'string' || !/^[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9a-f]{64}\.jpg$/.test(path)) return json({ error: 'bad_path' }, 400);

  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
  const { data: user } = await sb.auth.getUser();
  if (!user?.user) return json({ error: 'unauthorized' }, 401);
  const file = await sb.storage.from('receipts').download(path);
  if (file.error || !file.data) return json({ error: 'not_found' }, 404);
  const bytes = new Uint8Array(await file.data.arrayBuffer());
  let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));

  const client = new Anthropic({ apiKey: key });
  let res;
  try {
    res = await client.messages.parse({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      output_config: { effort: 'medium', format: zodOutputFormat(Result) },
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: btoa(bin) } },
        { type: 'text', text: PROMPT },
      ] }],
    });
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return json({ error: 'busy' }, 429);
    if (e instanceof Anthropic.APIError) return json({ error: 'reader_failed', status: e.status }, 502);
    return json({ error: 'reader_failed' }, 502);
  }
  if (res.stop_reason === 'refusal' || !res.parsed_output) return json({ error: 'unreadable' }, 422);
  const out = res.parsed_output;

  // Validate each receipt arithmetically and drop duplicate copies of the same transaction.
  const seen = new Set<string>(); const receipts = [];
  for (const r of out.receipts) {
    const total = cents(r.total); const purchase = cents(r.purchase); const extra = (cents(r.surcharge) ?? 0) + (cents(r.tip) ?? 0);
    const ref = r.txn_ref ? r.txn_ref.replace(/\D/g, '') : null;
    if (ref && seen.has(ref)) continue;
    if (ref) seen.add(ref);
    const amount = total ?? (purchase !== null ? purchase + extra : null);
    const adds_up = total === null || purchase === null || purchase + extra === total;
    const declined = r.status === 'declined' || r.status === 'cancelled';
    receipts.push({ amount_cents: amount, refund: r.refund, approved: r.status === 'approved', declined, txn_ref: ref, time: r.time, copy: r.copy,
      clear: amount !== null && r.legible && adds_up && r.status === 'approved' });
  }
  const counted = receipts.filter((r) => !r.declined && r.amount_cents);
  const sum = counted.reduce((t, r) => t + (r.refund ? -r.amount_cents! : r.amount_cents!), 0);
  return json({ extraction: {
    multi: true, source: 'claude', receipts, amount_cents: receipts.length ? sum : null,
    kind: out.settlement_report ? 'settlement' : receipts.length ? 'transaction' : 'unknown',
    uncertain: out.settlement_report || !receipts.length || receipts.some((r) => !r.clear && !r.declined),
    is_refund: false, txn_ref: null, provider: null,
    notes: [out.settlement_report ? 'This looks like a settlement report, not sale receipts.' : null,
      receipts.some((r) => r.declined) ? 'A declined receipt was left out.' : null,
      receipts.some((r) => !r.clear && !r.declined) ? 'Some amounts could not be read for sure. Check them.' : null,
      out.notes || null].filter(Boolean),
  } });
});
