// Build the static site for Vercel into dist/vercel.
//   node scripts/build-vercel.mjs [path/to/sales.json]
// On Vercel: build command `node scripts/build-vercel.mjs`, output `dist/vercel`,
// with the sales JSON in the SALES_JSON environment variable.
// The optional sales file is copied to data/sales.json in the build output
// only. It is never written into the repository (dist/ is git-ignored).
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'dist', 'vercel');
rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, 'src'), { recursive: true });
for (const f of ['index.html', 'styles.css']) cpSync(join(ROOT, f), join(OUT, f));
for (const f of ['app.js', 'csv.js', 'money.js', 'storage.js', 'time.js', 'wakawax.js']) cpSync(join(ROOT, 'src', f), join(OUT, 'src', f));
writeFileSync(join(OUT, 'vercel.json'), JSON.stringify({
  headers: [{ source: '/(.*)', headers: [
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'no-referrer' },
    { key: 'X-Frame-Options', value: 'DENY' },
  ] }],
}, null, 2));
// Sales come from a file argument, or from the SALES_JSON environment variable
// (set privately in the Vercel project, so the data never enters the repo).
const salesText = process.argv[2] ? readFileSync(process.argv[2], 'utf8') : process.env.SALES_JSON;
if (salesText) {
  const rows = JSON.parse(salesText);
  if (!Array.isArray(rows)) throw new Error('sales file must be a JSON array of days');
  mkdirSync(join(OUT, 'data'), { recursive: true });
  writeFileSync(join(OUT, 'data', 'sales.json'), JSON.stringify(rows));
  console.log(`included ${rows.length} days of sales`);
}
console.log(`built ${OUT}`);
