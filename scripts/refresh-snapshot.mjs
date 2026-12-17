// node scripts/refresh-snapshot.mjs [snapshot.json]
// Copies a new snapshot to site/snapshot.json (the one copy the page fetches and the function imports).
// Source: the argument, else SNAPSHOT_FROM, else the default below. site/index.html is edited by hand, not produced here.
// Target: site/snapshot.json, or SNAPSHOT_TO (used by the test, which must not touch the real file).
// The source is read and checked first: a file that is not JSON or holds no product rows is refused and the target is left as it was.
import { copyFileSync, existsSync, readFileSync } from 'node:fs';

const refuse = (why) => { console.error(`refresh-snapshot: ${why}; site/snapshot.json was not changed`); process.exit(1); };
const from = process.argv[2] || process.env.SNAPSHOT_FROM || '/home/dev/scratch/pokemon-site-1213/collectr/snapshot.json';
const to = process.env.SNAPSHOT_TO || new URL('../site/snapshot.json', import.meta.url);
if (!existsSync(from)) refuse(`no snapshot file at ${from} (give a path as the argument or in SNAPSHOT_FROM)`);
let data;
try { data = JSON.parse(readFileSync(from, 'utf8')); } catch { refuse(`${from} is not valid JSON`); }
if (!data || !Array.isArray(data.portfolios)) refuse(`${from} has no portfolios list`);
const rows = data.portfolios.reduce((n, p) => n + (p && Array.isArray(p.items) ? p.items.length : 0), 0);
if (rows === 0) refuse(`${from} has 0 product rows`);
copyFileSync(from, to);
console.log(`refresh-snapshot: OK, site/snapshot.json copied from ${from}, snapshot rows ${rows}`);
