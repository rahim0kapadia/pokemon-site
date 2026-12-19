// POST /api/order : mails the order to the owner and, when the buyer gave an email, a confirmation to the buyer.
// Public endpoint that sends mail from the owner's domain to a caller-supplied address, so: nothing the client
// sends reaches the buyer's mail at all: it holds fixed lines and products, stock and prices from the snapshot.
import { WorkerMailer } from 'worker-mailer';
// The same file the page fetches. One deploy publishes both, so page and function cannot disagree.
import snapshot from '../../site/snapshot.json';

// The page is served by the same Pages project, so a request from the function's own origin (the project's
// pages.dev address before the domain points here) is allowed too; see `allowed` below.
const ALLOWED_ORIGINS = ['https://pokemon.rahimkapadia.com'];
const FROM = 'PokemonOrder@rahimkapadia.com';
const TABS = { 'Pops min 80%': { tab: '80%', rate: 0.80 }, 'Pops min 85%': { tab: '85%', rate: 0.85 } };
const MINIMUM = 500; // whole dollars; the test checks that the page has the same
const MAX_BODY = 20 * 1024; // bytes
const MAX_LINES = 60;
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const LIMITS = { ip: 5 /* per hour */, email: 3 /* per day */, all: 100 /* per day */ };

// Same arithmetic as the page (index.html averageOf / cent / priceOf). The one rounding: half-up, to whole cents.
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
const cents = (n) => Math.round(n * 100 + 1e-9);
const priceCents = (it, rate) => {
  if (num(it.market) == null) return null;
  const average = num(it.tcg) == null ? it.market : (it.market + it.tcg) / 2;
  return cents(average * rate);
};
const money = (c) => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const totalCents = (lines) => lines.reduce((sum, l) => sum + l.cents * l.qty, 0);

// portfolio name -> Map(trimmed product name -> snapshot item; null when two rows share a name, which is refused).
// A product with no price is not in the store; the page leaves the same ones out.
const STOCK = new Map(snapshot.portfolios.filter((p) => TABS[p.name]).map((p) => {
  const byName = new Map();
  for (const it of p.items.filter((i) => priceCents(i, TABS[p.name].rate) > 0)) {
    const key = String(it.name).trim();
    byName.set(key, byName.has(key) ? null : it);
  }
  return [p.name, byName];
}));
// Everything that can be ordered, both lists.
const ALL = [...STOCK].flatMap(([list, byName]) => [...byName.values()].filter((it) => it && it.qty > 0).map((it) => ({ qty: it.qty, cents: priceCents(it, TABS[list].rate) })));

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const clean = (s) => String(s).replace(new RegExp(CONTROL, 'g'), ' ').trim();
// Mirrored in the page (site/index.html); the test checks the two patterns are the same text.
const EMAIL = /^[A-Za-z0-9_+-]+(\.[A-Za-z0-9_+-]+)*@[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/;

class Refuse extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (message) => { throw new Refuse(400, message); };
// Mirrored in the page; the test checks that both lines are the same text. NFKC folds fullwidth and other look-alike forms to
// plain ones, then curly quotes and long dashes become plain (after NFKC, which makes some of them), before the rules below read the name.
const plain = (s) => s.normalize('NFKC').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, '-');
const NAME_CHARS = /^[\p{L}\p{M}\p{Nd} '".,:\-()&\/#+!\u00ae]+$/u;
// The name and the store name: one rule, but a store name may hold a dot followed by letters (PokeShop.com).
function nameRule(label, v, isStore = false) {
  const s = plain(v).trim().replace(/ +/g, ' ');
  if (s.length < 1 || s.length > 80) bad(label + ' is required, 80 characters at most');
  // No @, "://" or "www." in either. Both go into the owner's mail only; the buyer's mail holds no client text.
  if (!NAME_CHARS.test(s) || !/[\p{L}\p{Nd}]/u.test(s)) bad(label + ': letters, numbers, spaces and \' " . , : - ( ) & / # + ! \u00ae only');
  if (/:\/\/|www\.|@/iu.test(s)) bad(label + (isStore ? ': no www. or ://' : ': no links or email addresses, and put a space after a period'));
  if (!isStore && /\.\p{L}{2,}/u.test(s)) bad(label + ': no links or email addresses, and put a space after a period');
  return s;
}
// The usual cause of the two stock refusals: a page left open across the daily stock refresh.
const CHANGED = 'The stock has changed since the page was opened: reload the page to see what is left.';

// Under the minimum an order passes only when the whole stock is worth less than it and the order holds the whole stock.
function checkMinimum(lines) {
  const min = MINIMUM * 100, total = totalCents(lines), units = (all) => all.reduce((n, l) => n + l.qty, 0);
  if (total >= min) return;
  const least = 'The minimum order is $' + MINIMUM.toLocaleString('en-US'), comes = ' This order comes to ' + money(total) + '.';
  if (totalCents(ALL) >= min) bad(least + '.' + comes);
  if (units(lines) < units(ALL)) bad(least + '. All our stock together is less, so an order has to take all of it.' + comes);
}

function validate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('Bad request');
  const { phone, items } = body;
  const email = body.email ?? '';
  const note = body.note ?? '';
  // A page opened before the store field existed sends no store key: taken, as "(not given)". Any store sent is checked.
  const store = Object.hasOwn(body, 'store') ? { store: body.store } : {};
  for (const [field, v] of Object.entries({ name: body.name, ...store, phone, email, note })) {
    if (typeof v !== 'string') bad(field + ' must be text');
  }
  // CR, LF or any other control character in a field that reaches a mail header: refused, not cleaned.
  // Load-bearing: the mail library writes header values as they are.
  for (const [field, v] of Object.entries({ name: body.name, ...store, phone, email })) {
    if (CONTROL.test(v)) bad(field + ' has a character that is not allowed');
  }
  const name = nameRule('Name', body.name);
  const storeName = 'store' in store ? nameRule('Store name', store.store, true) : null;

  if (phone.length > 25 || !/^[0-9 +().#x-]+$/.test(phone) || phone.replace(/\D/g, '').length < 10) {
    bad('Phone: at least 10 digits, 25 characters at most');
  }
  if (email !== '' && (email.length > 120 || !EMAIL.test(email))) bad('Email is not a valid address');
  if (note.length > 500) bad('Note: 500 characters at most');

  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_LINES) bad('Order needs 1 to ' + MAX_LINES + ' lines');
  const seen = new Set();
  const lines = items.map((line) => {
    if (!line || typeof line !== 'object' || typeof line.name !== 'string' || typeof line.portfolio !== 'string') bad('Bad order line');
    const tab = Object.hasOwn(TABS, line.portfolio) ? TABS[line.portfolio] : bad('Unknown list');
    if (line.tab !== tab.tab) bad('Unknown list');
    const key = line.name.trim();
    const item = STOCK.get(line.portfolio)?.get(key) ?? bad('A product in the order is not on the list now. ' + CHANGED);
    if (seen.has(line.portfolio + '\n' + key)) bad('A product is in the order twice');
    seen.add(line.portfolio + '\n' + key);
    if (!Number.isInteger(line.qty) || line.qty < 1 || line.qty > item.qty) bad('A quantity is more than what is in stock now. ' + CHANGED);
    // Name and price are the server's. line.priceEach is never read.
    return { tab: tab.tab, name: clean(item.name), qty: line.qty, cents: priceCents(item, tab.rate) };
  });
  checkMinimum(lines);
  return { name, store: storeName, phone: phone.trim(), email, note: note.replace(/\r\n?/g, '\n').replace(/[^\S\n]|[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim(), lines };
}

function orderLines(lines) {
  const out = lines.map((l) => `- [${l.tab}] ${l.name} x ${l.qty}: ${money(l.cents)} each = ${money(l.cents * l.qty)}`);
  out.push('', 'Total: ' + money(totalCents(lines)));
  return out.join('\n');
}

// What one connection is for the per-IP limit: an IPv4 address whole; an IPv6 address by its /64 (one host is handed
// a whole /64, so its last 64 bits are free to rotate); an IPv4-mapped IPv6 address as that IPv4 address.
// Text that is not an address is returned as it is.
function rateIp(ip) {
  if (!ip.includes(':')) return ip;
  let s = ip.toLowerCase();
  const v4 = s.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/); // dotted tail = the last two groups
  if (v4) s = v4[1] + ((+v4[2] << 8) | +v4[3]).toString(16) + ':' + ((+v4[4] << 8) | +v4[5]).toString(16);
  const halves = s.split('::');
  if (halves.length > 2) return ip;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves[1] ? halves[1].split(':') : [];
  const gap = 8 - head.length - tail.length; // the groups "::" stands for
  if (halves.length === 2 ? gap < 1 : gap !== 0) return ip;
  const groups = [...head, ...Array(gap).fill('0'), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return ip;
  const n = groups.map((g) => parseInt(g, 16));
  if (n.slice(0, 5).every((g) => g === 0) && n[5] === 0xffff) return `${n[6] >> 8}.${n[6] & 255}.${n[7] >> 8}.${n[7] & 255}`;
  return n.slice(0, 4).map((g) => g.toString(16)).join(':') + '::/64';
}
// The buyer-email limit counts one mailbox: lower-cased, a "+tag" dropped. Dots stay (other mailboxes at most providers).
const rateEmail = (email) => email.toLowerCase().replace(/\+[^@]*@/, '@');

const hash = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');

// Counts this order against its three limits, or refuses it. One batch = one transaction on a single-threaded
// database, and the INSERT only happens while all three counts are under their limit, so requests arriving at
// once cannot share a slot. A refused order counts nothing. Rows older than a day are deleted on the way.
const COUNTS = `SELECT (SELECT COUNT(*) FROM hits WHERE k = ?1 AND t > ?3 - ${HOUR}) AS ip,
  (SELECT COUNT(*) FROM hits WHERE k = 'all' AND t > ?3 - ${DAY}) AS total,
  (SELECT COUNT(*) FROM hits WHERE k = ?2 AND t > ?3 - ${DAY}) AS email`;
async function countOrder(db, ip, email) {
  const now = Date.now();
  const keys = ['ip-' + await hash(rateIp(ip)), email ? 'to-' + await hash(rateEmail(email)) : null, now];
  const [, seen, put] = await db.batch([
    db.prepare('DELETE FROM hits WHERE t <= ?1').bind(now - DAY),
    db.prepare(COUNTS).bind(...keys),
    db.prepare(`WITH c AS (${COUNTS}) INSERT INTO hits (k, t)
      SELECT k, ?3 FROM (SELECT ?1 AS k UNION ALL SELECT 'all' UNION ALL SELECT ?2 WHERE ?2 IS NOT NULL), c
      WHERE c.ip < ${LIMITS.ip} AND c.total < ${LIMITS.all} AND c.email < ${LIMITS.email}`).bind(...keys),
  ]);
  if (put.meta.changes > 0) return;
  const c = seen.results[0];
  throw new Refuse(429, c.ip >= LIMITS.ip ? 'Too many orders from this connection. Try again in an hour.'
    : c.total >= LIMITS.all ? 'Too many orders today. Please try again tomorrow.' : 'Too many orders for this email today.');
}

export async function onRequest({ request, env }) {
  const origin = request.headers.get('origin');
  let own = null;
  try { own = new URL(request.url).origin; } catch {}
  const allowed = origin != null && (ALLOWED_ORIGINS.includes(origin) || origin === own);
  const cors = allowed ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors } });
  let mailer;
  try {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' } });
    }
    if (request.method !== 'POST') throw new Refuse(405, 'POST only');
    if (!allowed) throw new Refuse(403, 'Origin not allowed');
    if (!/^application\/json\b/i.test(request.headers.get('content-type') || '')) throw new Refuse(415, 'JSON only');
    if (Number(request.headers.get('content-length')) > MAX_BODY) throw new Refuse(413, 'Order is too large');
    const raw = await request.text();
    if (new TextEncoder().encode(raw).length > MAX_BODY) throw new Refuse(413, 'Order is too large');
    let body;
    try { body = JSON.parse(raw); } catch { bad('Bad request'); }

    // Honeypot: a filled "website" is a bot. It gets the same answer as a real order and nothing is sent.
    if (body && typeof body === 'object' && body.website !== undefined && body.website !== '') return json(200, { ok: true });

    const order = validate(body);
    if (!env.SMTP_USER || !env.SMTP_PASS || !EMAIL.test(env.ORDER_TO || '')) throw new Refuse(500, 'Order mail is not set up');
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

    // Rate limit. If the store cannot be reached the order still reaches the owner, but no mail goes to a caller-supplied address.
    let storeOk = true;
    try {
      await countOrder(env.DB, ip, order.email);
    } catch (e) {
      if (e instanceof Refuse) throw e;
      storeOk = false;
      console.error('rate store unavailable, buyer confirmation off for this order:', e.message);
    }

    const list = orderLines(order.lines);
    try {
      // TLS from the first byte, always (the library cannot require STARTTLS, so there is no other mode). One connection for both mails.
      mailer = await WorkerMailer.connect({
        host: env.SMTP_HOST || 'smtp.ionos.com', port: Number(env.SMTP_PORT) || 465, secure: true, startTls: false,
        credentials: { username: env.SMTP_USER, password: env.SMTP_PASS }, authType: ['plain', 'login'],
        socketTimeoutMs: 10e3, responseTimeoutMs: 15e3,
      });
      await mailer.send({
        from: FROM, to: env.ORDER_TO, reply: order.email || undefined,
        subject: 'Pokemon order: ' + (order.store == null ? order.name : `${order.store} (${order.name})`),
        text: ['New Pokemon order', '', 'Name: ' + order.name, 'Store: ' + (order.store ?? '(not given)'), 'Phone: ' + order.phone, 'Email: ' + (order.email || '(none given)'),
          'Note: ' + (order.note || '(none)'), '', list, '',
          `Prices from the list as of ${clean(snapshot.asOf)} (TCGplayer ${clean(snapshot.tcgAsOf)}).`, 'Sent from IP ' + clean(ip),
          'Buyer confirmation: ' + (!order.email ? 'none, no buyer email.' : storeOk ? 'attempted right after this mail.' : 'not sent, the rate store was unavailable.')].join('\n'),
      });
    } catch (e) {
      console.error('order mail failed:', e.message);
      throw new Refuse(502, 'The order could not be sent. Please try again.');
    }

    if (order.email && storeOk) {
      try {
        await mailer.send({
          from: FROM, to: order.email, reply: FROM, subject: 'Your Pokemon order', // a buyer's reply goes to the order mailbox
          headers: { 'Auto-Submitted': 'auto-generated' },
          // No client text at all here, not even the name: fixed lines and the server's product lines only.
          text: ['Hi,', '', 'Thanks for your order. This is what we received:', '', list, '',
            'Delivery and payment are in person. Check everything before you pay, and hand back anything you don\'t want. Pay cash or Zelle. Once you pay, all sales are final.', 'Rahim will call you from (650) 484-6374 to confirm before delivery.', '',
            'If you did not place this order, you can ignore this email.'].join('\n'),
        });
      } catch (e) {
        console.error('order sent, buyer confirmation failed:', e.message); // the order arrived, so the answer stays 200
      }
    }
    return json(200, { ok: true });
  } catch (e) {
    if (e instanceof Refuse) return json(e.status, { ok: false, error: e.message });
    console.error('order function error:', e);
    return json(500, { ok: false, error: 'Something went wrong. Please try again.' });
  } finally {
    await mailer?.close().catch(() => {});
  }
}
