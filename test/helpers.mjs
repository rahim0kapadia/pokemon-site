// Shared by order.test.mjs and e2e.mjs: a local SMTP catcher that speaks TLS from the first byte (self-signed
// certificate made for the run) and `wrangler pages dev` instances with a fresh local D1 each.
// Nothing leaves 127.0.0.1, and every address used in the tests is under .test (reserved, never deliverable).
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
const run = mkdtempSync(join(tmpdir(), 'pokemon-store-test-'));
const KEY = join(run, 'key.pem');
const CERT = join(run, 'cert.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', KEY, '-out', CERT, '-days', '2',
  '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });

// ---- SMTP catcher: TLS from the start, login required ----
export const mails = [];
export const rejectRcpt = new Set();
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
  onAuth: (auth, session, cb) => (auth.username === USER && auth.password === PASS ? cb(null, { user: 1 }) : cb(new Error('bad login'))),
  onRcptTo: (addr, session, cb) => cb(rejectRcpt.has(addr.address) ? new Error('recipient refused') : null),
  onData(stream, session, cb) {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => { mails.push(parse(Buffer.concat(chunks).toString('utf8'), session.envelope)); cb(); });
  },
});
smtp.on('error', () => {}); // a client that refuses the certificate ends its handshake; that is a test case, not a failure
await new Promise((ok) => smtp.listen(0, '127.0.0.1', ok));

const freePort = () => new Promise((ok) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

// ---- one `wrangler pages dev` ----
// root: the project folder to serve. schema: false leaves the local D1 without its table (the "store unavailable" case).
// trustCatcher: false starts the runtime without the catcher's certificate, as production would see it. vars: overrides ('' = unset).
// The server runs in its own process group beside a `cat` that reads fd 3, a pipe from this process. However this process ends
// (SIGKILL too), the pipe closes, cat ends and the sh around it kills the group: the server, its workerd and its esbuild.
const WATCHED = '{ cat <&3; kill -9 0; } & exec "$0" "$@" 3<&-';
const running = new Set();
export async function startDev({ root = ROOT, schema = true, trustCatcher = true, vars = {} } = {}) {
  const persist = mkdtempSync(join(run, 'state-'));
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true', CI: '1' };
  delete env.NODE_EXTRA_CA_CERTS;
  if (schema) execFileSync(WRANGLER, ['d1', 'execute', 'DB', '--local', '--persist-to', persist, '--file', join(ROOT, 'schema.sql')], { cwd: root, env, stdio: 'ignore' });
  if (trustCatcher) env.NODE_EXTRA_CA_CERTS = CERT;
  const all = { SMTP_HOST: 'localhost', SMTP_PORT: String(smtp.server.address().port), SMTP_USER: USER, SMTP_PASS: PASS, ORDER_TO: OWNER, ...vars };
  const port = await freePort();
  const child = spawn('sh', ['-c', WATCHED, WRANGLER, 'pages', 'dev', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(await freePort()), '--persist-to', persist,
    ...Object.entries(all).filter(([, v]) => v !== '').flatMap(([k, v]) => ['-b', `${k}=${v}`])], { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  const dev = { base: `http://127.0.0.1:${port}`, log: '', stop: () => { running.delete(dev); try { process.kill(-child.pid, 'SIGKILL'); } catch {} } };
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

export async function stopAll() {
  for (const dev of [...running]) dev.stop();
  await new Promise((ok) => smtp.close(ok));
  rmSync(run, { recursive: true, force: true });
  rmSync(TMP, { recursive: true, force: true });
}
process.on('exit', () => { for (const dev of running) dev.stop(); });
for (const [sig, n] of [['SIGTERM', 15], ['SIGINT', 2], ['SIGHUP', 1]]) process.on(sig, () => process.exit(128 + n)); // ponytail: SIGKILL (timeout -s KILL, the OOM killer) still leaves wrangler running; nothing in-process can catch it
