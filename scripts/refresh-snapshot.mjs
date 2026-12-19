// node scripts/refresh-snapshot.mjs [snapshot.json]
// Copies a new snapshot to site/snapshot.json (the one copy the page fetches and the function imports).
// Source: the argument, else SNAPSHOT_FROM, else the default below. site/index.html is edited by hand, not produced here.
// Target: site/snapshot.json, or SNAPSHOT_TO (used by the test, which must not touch the real file).
// The source is read and checked first: a file that is not JSON, holds no product rows, holds a row that is not a product
// (name, whole qty, market a price above 0, tcg a price or null) or holds neither of the page's two lists is refused and the target is left as it was.
import { copyFileSync, existsSync, readFileSync } from 'node:fs';

const refuse = (why) => { console.error(`refresh-snapshot: ${why}; site/snapshot.json was not changed`); process.exit(1); };
const from = process.argv[2] || process.env.SNAPSHOT_FROM || '/home/dev/scratch/pokemon-site-1213/collectr/snapshot.json';
const to = process.env.SNAPSHOT_TO || new URL('../site/snapshot.json', import.meta.url);
if (!existsSync(from)) refuse(`no snapshot file at ${from} (give a path as the argument or in SNAPSHOT_FROM)`);
let data;
try { data = JSON.parse(readFileSync(from, 'utf8')); } catch { refuse(`${from} is not valid JSON`); }
if (!data || !Array.isArray(data.portfolios)) refuse(`${from} has no portfolios list`);
// Every row is checked before the write and the first fault is named. PAGE_LISTS: the two portfolio names the page
// (site/index.html PORTFOLIOS) and the function (functions/api/order.js TABS) read; change all three together.
const PAGE_LISTS = ['Pops min 80%', 'Pops min 85%'];
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isName = (x) => typeof x === 'string' && x.trim() !== '';
const isNumber = (x) => typeof x === 'number' && Number.isFinite(x);
let rows = 0;
data.portfolios.forEach((p, i) => {
  const at = `${from}: portfolio ${i + 1}`;
  if (!isObj(p)) refuse(`${at} is not an object`);
  if (!isName(p.name)) refuse(`${at} has no name`);
  if (!Array.isArray(p.items)) refuse(`${at} has no items list`);
  p.items.forEach((it, j) => {
    const row = `${at}, item ${j + 1}`;
    if (!isObj(it)) refuse(`${row} is not an object`);
    if (!isName(it.name)) refuse(`${row} has no name`);
    if (!Number.isInteger(it.qty) || it.qty < 0) refuse(`${row} has a qty that is not a whole number of 0 or more`);
    if (!isNumber(it.market) || it.market <= 0) refuse(`${row} (${it.name.trim()}) has a market that is not a number above 0`);
    if (it.tcg !== null && (!isNumber(it.tcg) || it.tcg < 0)) refuse(`${row} has a tcg that is not a number of 0 or more, or null`);
    rows += 1;
  });
});
if (rows === 0) refuse(`${from} has 0 product rows`);
if (!data.portfolios.some((p) => PAGE_LISTS.includes(p.name))) refuse(`${from} has no portfolio named ${PAGE_LISTS.join(' or ')}`);
copyFileSync(from, to);
console.log(`refresh-snapshot: OK, site/snapshot.json copied from ${from}, snapshot rows ${rows}`);
