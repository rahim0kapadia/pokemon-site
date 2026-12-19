// node test/cleanup.test.mjs : a test run stopped by a signal (timeout's SIGTERM, Ctrl+C's SIGINT) takes its `wrangler pages dev` with it.
// Without this, each stopped run leaves a wrangler and its workerd running for good.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HELPERS = fileURLToPath(new URL('./helpers.mjs', import.meta.url));
const left = (port) => { try { return execFileSync('pgrep', ['-f', `(--port ${port} |127\\.0\\.0\\.1:${port}\\b)`], { encoding: 'utf8' }).trim(); } catch { return ''; } };

for (const signal of ['SIGTERM', 'SIGINT']) {
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `const { startDev } = await import(${JSON.stringify(HELPERS)}); const d = await startDev(); console.log('READY', new URL(d.base).port); setInterval(() => {}, 1e6);`],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((ok, no) => {
    let out = '';
    child.stdout.on('data', (d) => { out += d; const m = out.match(/READY (\d+)/); if (m) ok(m[1]); });
    child.on('exit', (code) => no(new Error(`helper child exited ${code} before wrangler started`)));
  });
  assert.ok(left(port), `wrangler on port ${port} should be running before the ${signal}`);
  child.kill(signal);
  await new Promise((ok) => child.on('exit', ok));
  let survivors = '';
  for (let i = 0; i < 20 && (survivors = left(port)); i++) await new Promise((r) => setTimeout(r, 250));
  assert.equal(survivors, '', `${signal} left wrangler/workerd running on port ${port}: pids ${survivors}`);
  console.log(`ok: ${signal} stops wrangler on port ${port}`);
}
