// node test/refresh-snapshot.test.mjs : scripts/refresh-snapshot.mjs refuses a snapshot with no product rows and
// leaves its target unchanged. The target here is a temp copy (SNAPSHOT_TO), never the real site/snapshot.json.
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/refresh-snapshot.mjs', import.meta.url));
const real = fileURLToPath(new URL('../site/snapshot.json', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'refresh-snapshot-test-'));
const target = join(dir, 'target.json');
const source = join(dir, 'source.json');
copyFileSync(real, target);
const before = readFileSync(target, 'utf8');
const run = (text) => {
  writeFileSync(source, text);
  return spawnSync(process.execPath, [script, source], { env: { ...process.env, SNAPSHOT_TO: target }, encoding: 'utf8' });
};
const row = { name: 'made up', qty: 1, market: 1, tcg: null };
try {
  for (const [what, text, says] of [
    ['empty: portfolios with no items', JSON.stringify({ portfolios: [{ name: 'Pops min 80%', items: [] }, { name: 'Pops min 85%', items: [] }] }), 'has 0 product rows'],
    ['empty: no portfolios at all', JSON.stringify({ portfolios: [] }), 'has 0 product rows'],
    ['portfolios missing', JSON.stringify({ asOf: 'x' }), 'has no portfolios list'],
    ['portfolios not a list', JSON.stringify({ portfolios: { items: [1] } }), 'has no portfolios list'],
    ['not JSON', '<html>502 Bad Gateway</html>', 'is not valid JSON'],
    ['an empty file', '', 'is not valid JSON'],
    ['a row that is not a product', JSON.stringify({ portfolios: [{ name: 'x', items: [1] }] }), 'portfolio 1, item 1 is not an object'],
    ['a qty that is a string', JSON.stringify({ portfolios: [{ name: 'Pops min 80%', items: [{ ...row, qty: '2' }] }] }), 'item 1 has a qty that is not a whole number'],
    // a product with no price, or none above 0, is named
    ...[['a negative market', -1], ['a market of null', null], ['a market of 0', 0], ['a market that is a text', '12.50'], ['a market left out', undefined]].map(([what, market]) =>
      [what, JSON.stringify({ portfolios: [{ name: 'Pops min 80%', items: [row, { ...row, name: 'Costless Box ', market }] }] }), 'item 2 (Costless Box) has a market that is not a number above 0']),
    ['a tcg left out', JSON.stringify({ portfolios: [{ name: 'Pops min 80%', items: [{ name: 'made up', qty: 1, market: 1 }] }] }), 'item 1 has a tcg that is not a number'],
    ['an item with no name', JSON.stringify({ portfolios: [{ name: 'Pops min 80%', items: [{ ...row, name: ' ' }] }] }), 'item 1 has no name'],
    ['a portfolio with no name', JSON.stringify({ portfolios: [{ items: [row] }] }), 'portfolio 1 has no name'],
    ['only other portfolio names', JSON.stringify({ portfolios: [{ name: 'Personal collection', items: [row] }] }), 'has no portfolio named Pops min 80% or Pops min 85%'],
  ]) {
    const r = run(text);
    assert.strictEqual(r.status, 1, what + ': exit ' + r.status);
    assert.ok(r.stderr.includes(says) && r.stderr.trim().split('\n').length === 1, what + ': ' + r.stderr);
    assert.strictEqual(readFileSync(target, 'utf8'), before, what + ': the target changed');
  }
  // and a good snapshot still goes through, to the temp target
  const good = run(JSON.stringify({ portfolios: [{ name: 'Pops min 80%', items: [row, { ...row, qty: 0, tcg: 0 }] }, { name: 'Another list', items: [] }] }));
  assert.strictEqual(good.status, 0, good.stderr);
  assert.strictEqual(readFileSync(target, 'utf8'), readFileSync(source, 'utf8'));
  // and the real snapshot of this repo passes the same check
  const realRun = spawnSync(process.execPath, [script, real], { env: { ...process.env, SNAPSHOT_TO: target }, encoding: 'utf8' });
  assert.strictEqual(realRun.status, 0, realRun.stderr);
  assert.strictEqual(readFileSync(target, 'utf8'), before);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log('refresh-snapshot.test.mjs: all assertions passed (17 bad snapshots refused with the target unchanged, 1 good one and the real one copied)');
