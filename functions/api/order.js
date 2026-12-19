// POST /api/order : mails the order to the owner and, when the buyer gave an email, a confirmation to the buyer. With `wanted` in the
// body it is no order but a wish, or the check for wishes that are in stock now; both mail the owner only.
// Public endpoint that sends mail from the owner's domain to a caller-supplied address, so: nothing the client
// sends reaches the buyer's mail at all: it holds fixed lines and products, stock and prices from the snapshot.
import { WorkerMailer } from 'worker-mailer';
// The same file the page fetches. One deploy publishes both, so page and function cannot disagree.
import snapshot from '../../site/snapshot.json';
// Number -> name of every product ever published, for "What are you out of?". Public, like the stock file.
import PRODUCTS from '../../site/products.json';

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
const WISH_LIMITS = { ip: 3, email: 1 /* a wish has none */, all: 30 };
const KEEP = 180 * DAY, KEEP_TOLD = 30 * DAY; // a wish; a wish whose alert was sent. The page says 180 days
const LEASE = 10 * 60e3; // longer than the slowest mail: 10 s to connect and 10 answers of 15 s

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

// What the page shows as in stock, for the wishes: by number, or by name when a product is back under another number.
const HERE = snapshot.portfolios.filter((p) => TABS[p.name]).flatMap((p) => p.items.filter((i) => i.qty > 0 && priceCents(i, TABS[p.name].rate) > 0));
const hereOf = (id) => HERE.filter((i) => i.productId === id || String(i.name).trim() === PRODUCTS[id]);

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
function phoneRule(phone) {
  if (phone.length > 25 || !/^[0-9 +().#x-]+$/.test(phone) || phone.replace(/\D/g, '').length < 10) bad('Phone: at least 10 digits, 25 characters at most');
  return phone.trim();
}
const cleanText = (s) => s.replace(/\r\n?/g, '\n').replace(/[^\S\n]|[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim();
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

  phoneRule(phone);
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
  return { name, store: storeName, phone: phone.trim(), email, note: cleanText(note), lines };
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
  (SELECT COUNT(*) FROM hits WHERE k = ?4 AND t > ?3 - ${DAY}) AS total,
  (SELECT COUNT(*) FROM hits WHERE k = ?2 AND t > ?3 - ${DAY}) AS email`;
async function countOrder(db, ip, email, limits = LIMITS, kind = '', what = 'orders') {
  const now = Date.now();
  const keys = [kind + 'ip-' + await hash(rateIp(ip)), email ? 'to-' + await hash(rateEmail(email)) : null, now, kind + 'all'];
  const [, seen, put] = await db.batch([
    db.prepare('DELETE FROM hits WHERE t <= ?1').bind(now - DAY),
    db.prepare(COUNTS).bind(...keys),
    db.prepare(`WITH c AS (${COUNTS}) INSERT INTO hits (k, t)
      SELECT k, ?3 FROM (SELECT ?1 AS k UNION ALL SELECT ?4 UNION ALL SELECT ?2 WHERE ?2 IS NOT NULL), c
      WHERE c.ip < ${limits.ip} AND c.total < ${limits.all} AND c.email < ${limits.email}`).bind(...keys),
  ]);
  if (put.meta.changes > 0) return;
  const c = seen.results[0];
  throw new Refuse(429, c.ip >= limits.ip ? `Too many ${what} from this connection. Try again in an hour.`
    : c.total >= limits.all ? `Too many ${what} today. Please try again tomorrow.` : 'Too many orders for this email today.');
}

// ---- What are you out of? ----
const needMail = (env) => { if (!env.SMTP_USER || !env.SMTP_PASS || !EMAIL.test(env.ORDER_TO || '')) throw new Refuse(500, 'Order mail is not set up'); };
// TLS from the first byte, always (the library cannot require STARTTLS, so there is no other mode).
const connect = (env) => WorkerMailer.connect({
  host: env.SMTP_HOST || 'smtp.ionos.com', port: Number(env.SMTP_PORT) || 465, secure: true, startTls: false,
  credentials: { username: env.SMTP_USER, password: env.SMTP_PASS }, authType: ['plain', 'login'],
  socketTimeoutMs: 10e3, responseTimeoutMs: 15e3,
});
async function mailOwner(env, subject, lines) {
  let mailer;
  try {
    mailer = await connect(env);
    await mailer.send({ from: FROM, to: env.ORDER_TO, subject, text: lines.join('\n') });
  } catch (e) { throw Object.assign(e, { unsent: !mailer }); // no connection: nothing went out. Later than that it may have
  } finally { await mailer?.close().catch(() => {}); }
}
const dayOf = (t) => new Date(t).toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' });

function wishOf(w) {
  if (!w || typeof w !== 'object' || !Array.isArray(w.picks)) bad('Bad request');
  for (const field of ['store', 'phone', 'words']) if (typeof w[field] !== 'string') bad(field + ' must be text');
  if (w.picks.length > 20) bad('Pick 20 products at most.');
  if (w.words.length > 300) bad('Your own words: 300 characters at most.');
  const picks = [...new Set(w.picks)], words = cleanText(w.words);
  if (!picks.length && !words) bad('Pick a product, or write what you are out of.');
  if (words && !/[\p{L}\p{Nd}]/u.test(words)) bad('Your own words need a letter or a digit.');
  for (const id of picks) {
    if (typeof id !== 'string' || !Object.hasOwn(PRODUCTS, id)) bad('A product you picked is not on our list. Reload the page.');
    if (hereOf(id).length) bad(clean(PRODUCTS[id]) + ' is in stock right now. Reload the page to order it.');
  }
  return { store: nameRule('Store name', w.store, true), phone: phoneRule(w.phone), picks, words };
}

async function wanted(w, env, host, ip) {
  // A deployment under an address of its own (an older one, a preview) has another stock file and the same database.
  if (/^[^.]+\.[^.]+\.pages\.dev\.?$/.test(host)) throw new Refuse(403, 'This is an old copy of the page.');
  needMail(env);
  return w === 'check' ? tellWishes(env) : saveWish(wishOf(w), env, ip);
}

// Stored first, mailed second; the store reads "sent" only when both worked.
async function saveWish({ store, phone, picks, words }, env, ip) {
  const wish = crypto.randomUUID().slice(0, 8);
  try {
    await countOrder(env.DB, ip, '', WISH_LIMITS, 'wish-', 'wishes');
    const put = env.DB.prepare('INSERT INTO wanted (wish, store, phone, product, words, t) VALUES (?1, ?2, ?3, ?4, ?5, ?6)');
    await env.DB.batch([...picks.map((id) => [id, null]), ...(words ? [[null, words]] : [])].map((row) => put.bind(wish, store, phone, ...row, Date.now())));
  } catch (e) {
    if (e instanceof Refuse) throw e;
    console.error('wish not stored:', e.message);
    throw new Refuse(503, 'The list cannot be reached right now.');
  }
  try {
    await mailOwner(env, 'Out of something: ' + store, ['Store: ' + store, 'Phone: ' + phone, '',
      ...(picks.length ? ['Picked:', ...picks.map((id) => '- ' + clean(PRODUCTS[id])), 'If one of these is in stock on the page in the next 180 days, you get a mail.', ''] : []),
      ...(words ? ['In their own words:', '> ' + words.replace(/\n/g, '\n> '), 'No mail follows for these words. This is the one time you see them.', ''] : []),
      'The page told them that you read what they write, and that you get told they asked if something they picked shows up on it in the next 180 days. It promised no call and no text.', '',
      'To have this deleted, ask for wish ' + wish + ' to be deleted.']);
  } catch (e) {
    console.error('wish mail failed:', e.message);
    await env.DB.prepare('DELETE FROM wanted WHERE wish = ?1').bind(wish).run().catch(() => {}); // a row left behind raises an alert at most
    throw new Refuse(502, 'It did not get through to Rahim.');
  }
}

// Mails every wish whose product is in stock and that was not told yet. Anyone may call it, at any time and twice at once: it takes nothing from the
// request and answers no detail, and one wish is taken by one check only. 200 means: no such wish is left untold.
// `tried` is written before the mail and `told` after it. After a check that died between the two, or cannot tell whether its mail went out,
// the first check past LEASE tries again: an alert can come twice. It is missed when its mail fails and the product is gone before that check.
async function tellWishes(env) {
  const db = env.DB, now = Date.now(), due = JSON.stringify(Object.keys(PRODUCTS).filter((id) => hereOf(id).length));
  const DUE = 'told IS NULL AND product IN (SELECT value FROM json_each(?1))';
  const [, took, mine] = await db.batch([
    db.prepare('DELETE FROM wanted WHERE t <= ?1 OR told <= ?2').bind(now - KEEP, now - KEEP_TOLD),
    db.prepare(`UPDATE wanted SET tried = ?2 WHERE ${DUE} AND (tried IS NULL OR tried <= ?3)`).bind(due, now, now - LEASE),
    db.prepare('SELECT * FROM wanted WHERE tried = ?1 AND told IS NULL ORDER BY t, id').bind(now),
  ]);
  if (took.meta.changes > 0) {
    const ids = [...new Set(mine.results.map((r) => r.product))];
    try {
      await mailOwner(env, 'In stock and wanted: ' + clean(PRODUCTS[ids[0]]) + (ids.length > 1 ? ` and ${ids.length - 1} more` : ''), [
        'These are in stock on the page now, and stores asked for them. First to ask is first in the list.', '',
        ...ids.flatMap((id) => [`${clean(PRODUCTS[id])}: ${hereOf(id).reduce((n, i) => n + i.qty, 0)} in stock`,
          ...mine.results.filter((r) => r.product === id).map((r) => `- ${r.store}, ${r.phone}, asked ${dayOf(r.t)} (wish ${r.wish})`), '']),
        'Nothing was sent to them, and the page promised no call and no text.']);
    } catch (e) {
      console.error('alert mail failed:', e.message);
      // Nothing went out: free again after 15 s, in time for the job's second try after 20 s. Not at once: every check by anyone would be one more login.
      if (e.unsent) await db.prepare('UPDATE wanted SET tried = ?2 WHERE tried = ?1 AND told IS NULL').bind(now, now - LEASE + 15e3).run().catch(() => {});
      throw new Refuse(502, 'The alert mail failed.');
    }
    await db.prepare('UPDATE wanted SET told = ?2 WHERE tried = ?1 AND told IS NULL').bind(now, Date.now()).run();
  }
  if ((await db.prepare(`SELECT COUNT(*) AS n FROM wanted WHERE ${DUE}`).bind(due).first()).n) throw new Refuse(503, 'Another check is at work.');
  return { asOf: snapshot.asOf };
}

export async function onRequest(context) {
  const { request, env } = context;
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

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (body && typeof body === 'object' && body.wanted) {
      const work = wanted(body.wanted, env, new URL(request.url).hostname, ip);
      // Goes on when the caller hangs up, for up to 30 s more: enough for a usual mail and its mark, not for the slowest one (LEASE).
      context.waitUntil(work.catch(() => {}));
      return json(200, { ok: true, ...await work });
    }

    const order = validate(body);
    needMail(env);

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
      mailer = await connect(env); // one connection for both mails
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
