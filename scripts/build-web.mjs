// Build the WakaWax employee app (web/) into dist/web for Vercel.
// Required environment variables (set per environment in Vercel):
//   SUPABASE_URL                  e.g. https://xxxx.supabase.co
//   SUPABASE_PUBLISHABLE_KEY      sb_publishable_... (never the service-role key)
//   APP_ENV                       production | preview | development (optional)
import { cpSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'dist', 'web');
const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_PUBLISHABLE_KEY;
if (!url || !/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url)) throw new Error('SUPABASE_URL is missing or malformed');
if (!key || !/^(sb_publishable_|eyJ)/.test(key) || /service_role|sb_secret_/.test(key)) throw new Error('SUPABASE_PUBLISHABLE_KEY must be the publishable (public) key');

rmSync(OUT, { recursive: true, force: true });
cpSync(join(ROOT, 'web'), OUT, { recursive: true, filter: (src) => !src.endsWith('config.example.js') });
writeFileSync(join(OUT, 'js', 'config.js'),
  `export const CONFIG = ${JSON.stringify({ supabaseUrl: url, supabaseKey: key, environment: process.env.APP_ENV || process.env.VERCEL_ENV || 'development' })};\n`);
// Security headers live in /vercel.json at the repository root (Vercel only reads it there).
console.log(`built ${OUT} (${process.env.APP_ENV || process.env.VERCEL_ENV || 'development'})`);
