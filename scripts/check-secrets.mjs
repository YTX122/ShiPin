import fs from 'node:fs/promises';
import path from 'node:path';
const skip = new Set([
  'node_modules',
  '.git',
  'data',
  '.next',
  '.next-e2e',
  '.next-build',
  'test-results',
  'playwright-report',
  '.runtime',
  'coverage',
  'backups',
  'playwright-results',
]);
const findings = [];
async function scan(root) {
  for (const e of await fs.readdir(root, { withFileTypes: true })) {
    if (skip.has(e.name)) continue;
    const p = path.join(root, e.name);
    if (e.isDirectory()) await scan(p);
    else if (!e.name.startsWith('.env') || e.name === '.env.example') {
      const b = await fs.readFile(p);
      if (b.includes(0)) continue;
      const t = b.toString('utf8');
      if (
        /sk-[a-zA-Z0-9_-]{20,}/.test(t) ||
        /^(?:FAL_KEY|GATEWAY_API_KEY|ZOMIO_API_KEY)[ \t]*=[ \t]*[^\s#'"\r\n][^\s#\r\n]{12,}/m.test(t)
      )
        findings.push(p);
    }
  }
}
await scan(process.cwd());
for (const dir of ['.next/static', '.next-e2e/static', '.next-build/static'])
  try {
    await scan(dir);
  } catch {}
if (findings.length) {
  console.error('Possible credentials found in files (values withheld):', findings);
  process.exit(1);
}
console.log(
  'Source, templates and browser build: no matching real-key patterns found. This is a heuristic scan, not a guarantee.',
);
