// Build a single self-contained page for publishing as a private claude.ai page.
//   node scripts/build-artifact.mjs [out.html]
// Inlines styles.css and bundles src/*.js (each module in its own scope) into
// one <script>. No sales data is ever bundled: the page reads it from its own
// private database at run time.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const out = process.argv[2] || join(ROOT, 'dist', 'wakawax.html');

// Dependency order: each module only imports from modules above it.
const ORDER = ['time', 'money', 'csv', 'wakawax', 'storage', 'app'];

function bundleModule(name) {
  let src = read(`src/${name}.js`);
  const exported = [];
  src = src.replace(/^import \{([^}]+)\} from '\.\/([a-z]+)\.js';\s*$/gms, (_, names, from) => {
    if (!ORDER.slice(0, ORDER.indexOf(name)).includes(from)) throw new Error(`${name} imports ${from} out of order`);
    return `const {${names}} = __m.${from};`;
  });
  src = src.replace(/^export (async function|function|const|let|class) ([A-Za-z_$][\w$]*)/gm, (_, kind, id) => {
    exported.push(id);
    return `${kind} ${id}`;
  });
  if (/^\s*(import|export)\b/m.test(src)) throw new Error(`${name}: unhandled import/export syntax`);
  return `__m.${name} = (() => {\n${src}\nreturn { ${exported.join(', ')} };\n})();\n`;
}

const html = read('index.html');
const body = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>'))
  .replace(/\s*<script[^>]*src="src\/app\.js"[^>]*><\/script>/, '')
  .replace(/\s*<script src="https:\/\/cdnjs[^"]+"><\/script>/, '');
const jspdf = html.match(/<script src="(https:\/\/cdnjs[^"]+)"><\/script>/)[1];
const title = html.match(/<title>([^<]+)<\/title>/)[1];
const bundle = `const __m = {};\n${ORDER.map(bundleModule).join('\n')}`;

const page = `<title>${title}</title>
<meta name="claude:viewport-fit-sides" content="cover">
<meta name="theme-color" content="#0f766e">
<style>
${read('styles.css')}
</style>
${body.trim()}
<script src="${jspdf}"></script>
<script type="module">
${bundle.replace(/<\/script/gi, '<\\/script')}
</script>
`;
writeFileSync(out, page);
console.log(`wrote ${out} (${(page.length / 1024).toFixed(1)} KB)`);
