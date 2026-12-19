// Shared by order.test.mjs and e2e.mjs: a local SMTP catcher that speaks TLS from the first byte (self-signed
// certificate made for the run) and `wrangler pages dev` instances with a fresh local D1 each.
// Nothing leaves 127.0.0.1, and every address used in the tests is under .test (reserved, never deliverable).
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { SMTPServer } from 'smtp-server';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const TMP = join(ROOT, 'test', '.tmp'); // inside the project so a copied function still finds node_modules
export const FROM = 'PokemonOrder@rahimkapadia.com';
export const OWNER = 'owner@orders.test';
const WRANGLER = join(ROOT, 'node_modules', '.bin', 'wrangler');
const USER = 'catcher-user';
const PASS = 'catcher-pass';

mkdirSync(TMP, { recursive: true });

// ---- the minimum order ----
const MIN_LINE = /^const MINIMUM = (\d+);/m;
export const MINIMUM = Number(readFileSync(join(ROOT, 'functions/api/order.js'), 'utf8').match(MIN_LINE)[1]);
// The real amount first, then others, so that nothing holds for one number only.
export const MINIMUMS = [...new Set([MINIMUM, 100, 500, 1000])];
// A copy of the project with another minimum in the page and the function, and another snapshot and list of products when given. Tests about
// anything else use a minimum of $1, so that their small orders stay as they are.
export function copyProject(name, minimum, snapshot, products) {
  const dir = join(TMP, name);
  mkdirSync(join(dir, 'functions/api'), { recursive: true });
  for (const f of ['site', 'wrangler.toml']) cpSync(join(ROOT, f), join(dir, f), { recursive: true });
  for (const f of ['functions/api/order.js', 'site/index.html']) {
    const text = readFileSync(join(ROOT, f), 'utf8');
    if (!MIN_LINE.test(text)) throw new Error(f + ' has no MINIMUM line');
    writeFileSync(join(dir, f), text.replace(MIN_LINE, `const MINIMUM = ${minimum};`));
  }
  if (snapshot) writeFileSync(join(dir, 'site/snapshot.json'), JSON.stringify(snapshot));
  if (products) writeFileSync(join(dir, 'site/products.json'), JSON.stringify(products));
  return dir;
}
// Stock with prices made from the minimum `x`: Half is x/2, Under a cent less, Over a cent more. Dash has no price and Zero one of $0: not in the store.
const made = (rate, name, qty, price) => ({ name, qty, market: price / rate, tcg: price / rate, set: 'Test set' });
export const UNPRICED = [{ name: 'Dash', qty: 2, market: null, tcg: 119.19, set: 'Test set' }, { name: 'Zero', qty: 2, market: 0, tcg: 0, set: 'Test set' }];
const stockOf = (p80, p85) => ({ asOf: '2026-12-18 12:00 UTC', tcgAsOf: '2026-12-18 12:05 UTC', portfolios: [{ name: 'Pops min 80%', items: p80 }, { name: 'Pops min 85%', items: p85 }] });
export const limitStock = (x) => stockOf([made(0.8, 'Half', 3, x / 2), made(0.8, 'Under', 1, x / 2 - 0.01), ...UNPRICED], [made(0.85, 'Over', 1, x / 2 + 0.01)]);
// The whole stock comes to 3/4 of `x`: Half and two of Eighth. The two Twins share a name, so the function refuses them: they are no part of the whole stock.
export const smallStock = (x) => stockOf([made(0.8, 'Half', 1, x / 2), ...UNPRICED, made(0.8, 'Twin', 1, x), made(0.8, ' Twin ', 1, x), made(0.8, 'Gone', 0, x)], [made(0.85, 'Eighth', 2, x / 8)]);
const run = mkdtempSync(join(tmpdir(), 'pokemon-store-test-'));
const KEY = join(run, 'key.pem');
const CERT = join(run, 'cert.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', KEY, '-out', CERT, '-days', '2',
  '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });

// ---- SMTP catcher: TLS from the start, login required ----
export const mails = [];
export const rejectRcpt = new Set();
export const logins = { refused: 0 };
export const slow = { ms: 0, waiting: 0 }; // ms: how long the catcher takes over a recipient; waiting: how many it has been asked for
export const loseAnswer = new Set(); // a mail to one of these arrives, and the sender is told that it failed
const decodeQP = (s) => Buffer.from(s.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');
const decodeWord = (s) => s.replace(/=\?UTF-8\?Q\?([^?]*)\?=/g, (m, q) => decodeQP(q.replace(/_/g, ' ')));
function parse(raw, envelope) {
  const cut = raw.indexOf('\r\n\r\n');
  const headers = {};
  for (const h of raw.slice(0, cut).replace(/\r\n[ \t]+/g, ' ').split('\r\n')) headers[h.slice(0, h.indexOf(':')).toLowerCase()] = h.slice(h.indexOf(':') + 1).trim();
  headers.subject = decodeWord(headers.subject || '');
  // The library wraps the text in multipart/mixed > multipart/alternative; the mail must hold exactly one part, text/plain.
  const parts = raw.split('--' + (raw.match(/boundary="(alternative_[0-9a-f]+)"/) || [])[1]).slice(1, -1);
  const part = parts[0] || '';
  const partCut = part.indexOf('\r\n\r\n');
  return {
    from: envelope.mailFrom.address, to: envelope.rcptTo.map((r) => r.address), headers, raw, parts: parts.length,
    partType: (part.match(/Content-Type: ([^\r]*)/i) || [])[1],
    body: decodeQP(part.slice(partCut + 4)).replace(/\r\n/g, '\n').trimEnd(),
  };
}
const smtp = new SMTPServer({
  secure: true, key: readFileSync(KEY), cert: readFileSync(CERT), logger: false,
  onAuth: (auth, session, cb) => (auth.username === USER && auth.password === PASS ? cb(null, { user: 1 }) : (logins.refused++, cb(new Error('bad login')))),
  onRcptTo: (addr, session, cb) => { slow.waiting++; setTimeout(() => cb(rejectRcpt.has(addr.address) ? new Error('recipient refused') : null), slow.ms); },
  onData(stream, session, cb) {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => { mails.push(parse(Buffer.concat(chunks).toString('utf8'), session.envelope)); cb(session.envelope.rcptTo.some((r) => loseAnswer.has(r.address)) ? new Error('answer lost') : null); });
  },
});
smtp.on('error', () => {}); // a client that refuses the certificate ends its handshake; that is a test case, not a failure
await new Promise((ok) => smtp.listen(0, '127.0.0.1', ok));

const freePort = () => new Promise((ok) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

// ---- one `wrangler pages dev` ----
// root: the project folder to serve. schema: false leaves the local D1 without its table (the "store unavailable" case).
// trustCatcher: false starts the runtime without the catcher's certificate, as production would see it. vars: overrides ('' = unset).
// persist: the folder of another server's database, to share it (`dev.persist`).
// The server runs in its own process group beside a `cat` that reads fd 3, a pipe from this process. However this process ends
// (SIGKILL too), the pipe closes, cat ends and the sh around it kills the group: the server, its workerd and its esbuild.
const WATCHED = '{ cat <&3; kill -9 0; } & exec "$0" "$@" 3<&-';
const running = new Set();
export async function startDev({ root = ROOT, schema = true, trustCatcher = true, vars = {}, persist = mkdtempSync(join(run, 'state-')) } = {}) {
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true', CI: '1' };
  delete env.NODE_EXTRA_CA_CERTS;
  if (schema) execFileSync(WRANGLER, ['d1', 'execute', 'DB', '--local', '--persist-to', persist, '--file', join(ROOT, 'schema.sql')], { cwd: root, env, stdio: 'ignore' });
  if (trustCatcher) env.NODE_EXTRA_CA_CERTS = CERT;
  const all = { SMTP_HOST: 'localhost', SMTP_PORT: String(smtp.server.address().port), SMTP_USER: USER, SMTP_PASS: PASS, ORDER_TO: OWNER, ...vars };
  const port = await freePort();
  const child = spawn('sh', ['-c', WATCHED, WRANGLER, 'pages', 'dev', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(await freePort()), '--persist-to', persist,
    ...Object.entries(all).filter(([, v]) => v !== '').flatMap(([k, v]) => ['-b', `${k}=${v}`])], { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  const dev = { base: `http://127.0.0.1:${port}`, log: '', persist, stop: () => { running.delete(dev); try { process.kill(-child.pid, 'SIGKILL'); } catch {} } };
  child.stdout.on('data', (d) => { dev.log += d; });
  child.stderr.on('data', (d) => { dev.log += d; });
  running.add(dev);
  for (let i = 0; i < 240; i++) {
    try { if ((await fetch(dev.base + '/snapshot.json')).status === 200) return dev; } catch {}
    if (child.exitCode != null) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  dev.stop();
  throw new Error('wrangler pages dev did not start:\n' + dev.log);
}

// One SQL line on a server's database, beside the running server. Rows as arrays.
export function sql(dev, text, ...values) {
  const dir = join(dev.persist, 'v3/d1/miniflare-D1DatabaseObject'), file = readdirSync(dir).find((f) => /^[0-9a-f]{64}\.sqlite$/.test(f));
  const db = new DatabaseSync(join(dir, file));
  try { db.exec('PRAGMA busy_timeout = 5000'); return db.prepare(text).all(...values).map((r) => Object.values(r)); } finally { db.close(); }
}

export async function stopAll() {
  for (const dev of [...running]) dev.stop();
  await new Promise((ok) => smtp.close(ok));
  rmSync(run, { recursive: true, force: true });
  rmSync(TMP, { recursive: true, force: true });
}
process.on('exit', () => { for (const dev of running) dev.stop(); });
for (const [sig, n] of [['SIGTERM', 15], ['SIGINT', 2], ['SIGHUP', 1]]) process.on(sig, () => process.exit(128 + n));
