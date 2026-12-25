// node test/order.test.mjs : the real Pages Function under `wrangler pages dev` (local D1), a local TLS SMTP catcher
// and the real snapshot. Nothing leaves 127.0.0.1. Every address used here is under .test (reserved, never deliverable).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { FROM, MINIMUM, MINIMUMS, OWNER, ROOT, copyProject, limitStock, logins, loseAnswer, mails, rejectRcpt, slow, smallStock, sql, startDev, stopAll } from './helpers.mjs';

const ORIGIN = 'https://pokemon.rahimkapadia.com';
const snapshot = JSON.parse(readFileSync(join(ROOT, 'site/snapshot.json'), 'utf8'));
// The page's own price code, taken from site/index.html itself.
const html = readFileSync(join(ROOT, 'site/index.html'), 'utf8');
const pageSrc = html.slice(html.indexOf('const PORTFOLIOS'), html.indexOf('let portfolios'));
const page = new Function(pageSrc + '; return { PORTFOLIOS, ORDER_ENDPOINT, averageOf, priceOf, money };')();

// A copy of the project with a small made-up snapshot, because the real file has no rows without a price, with a price of 0 or with a shared name.
const ALT = copyProject('alt', 1, { asOf: 'made up', tcgAsOf: null, portfolios: [
  { name: 'Pops min 80%', items: [
    { name: 'Both ', qty: 3, market: 122.07, tcg: 119.19 }, { name: 'Cent', qty: 3, market: 10.01, tcg: 10.02 }, { name: 'Alone', qty: 3, market: 122.07, tcg: null },
    { name: 'Dash', qty: 3, market: null, tcg: 119.19 }, { name: 'Zero', qty: 3, market: 0, tcg: 0 }, { name: 'Speck', qty: 3, market: 0.005, tcg: 0.005 }, { name: 'Twin', qty: 3, market: 5, tcg: 5 }, { name: ' Twin ', qty: 3, market: 9, tcg: 9 }, { name: 'Gone', qty: 0, market: 5, tcg: 5 },
    { name: 'Half', qty: 3, market: 24.15, tcg: 24.12 }] },
  { name: 'Pops min 85%', items: [{ name: 'Both', qty: 1, market: 122.07, tcg: 119.19 }] },
  { name: 'Personal collection', items: [{ name: 'Mine', qty: 1, market: 1, tcg: 1 }] }] });
const LOW = copyProject('low', 1); // the project and the real snapshot with a minimum of $1; the minimum has its own tests below

const UNSET = [['SMTP_PASS', ''], ['SMTP_USER', ''], ['ORDER_TO', ''], ['ORDER_TO', 'not an address']];
// Started one after the other: instances started at the same moment collide on a port.
const main = await startDev({ root: LOW });
const noStore = await startDev({ root: LOW, schema: false });
const noTrust = await startDev({ root: LOW, trustCatcher: false });
const alt = await startDev({ root: ALT });
const noSecrets = await startDev({ root: LOW, vars: { SMTP_USER: '', SMTP_PASS: '', ORDER_TO: '' } }); // the state of the first deploy: no secret set yet
const unset = [];
for (const [k, v] of UNSET) unset.push(await startDev({ root: LOW, vars: { [k]: v } }));
const v6 = await startDev({ root: LOW }); // its own count, for the IPv6 cases

// The function's own two key helpers, taken from its source (the module itself cannot be imported into Node: it imports cloudflare:sockets).
const fnSrc = readFileSync(join(ROOT, 'functions/api/order.js'), 'utf8');
const { rateIp, rateEmail } = new Function(fnSrc.slice(fnSrc.indexOf('function rateIp'), fnSrc.indexOf('const hash =')) + '; return { rateIp, rateEmail };')();
// The buyer confirmation, whole: fixed lines around the server's order lines.
const BUYER_MAIL = (list) => ['Hi,', '', 'Thanks for your order. This is what we received:', '', ...list, '',
  'Delivery and payment are in person. Check everything before you pay, and hand back anything you don\'t want. Pay cash or Zelle. Once you pay, all sales are final.', 'Rahim will call you from (650) 484-6374 to confirm before delivery.', '',
  'If you did not place this order, you can ignore this email.'].join('\n');

// ---- helpers ----
let ipN = 0;
const freshIp = () => `198.18.${Math.floor(++ipN / 250)}.${ipN % 250}`; // 198.18.0.0/15, reserved for testing
const P80 = snapshot.portfolios.find((p) => p.name === 'Pops min 80%');
const P85 = snapshot.portfolios.find((p) => p.name === 'Pops min 85%');
const both = P80.items.find((i) => i.tcg != null && i.qty >= 2);  // Collectr and TCGplayer
const alone = P85.items[0];
const price = (it, rate) => Math.round((it.tcg == null ? it.market : (it.market + it.tcg) / 2) * rate * 100 + 1e-9) / 100;
const usd = (n) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const line80 = (over = {}) => ({ tab: '80%', portfolio: 'Pops min 80%', name: both.name, qty: 2, priceEach: price(both, 0.8), ...over });
const line85 = (over = {}) => ({ tab: '85%', portfolio: 'Pops min 85%', name: alone.name, qty: 1, priceEach: price(alone, 0.85), ...over });
const order = (over = {}) => ({ name: 'Ash Ketchum', phone: '(555) 010-0199', email: '', note: '', website: '', items: [line80()], ...over });
// One request to a dev server. `mails` is emptied first unless keep is set.
// The units that earlier orders took are put back first unless taken is set, so that every test starts from the stock file.
async function post(body, { dev = main, ip = freshIp(), method = 'POST', headers = {}, raw, keep = false, taken = false } = {}) {
  if (!keep) mails.length = 0;
  if (!taken) try { sql(dev, 'DELETE FROM taken'); } catch {} // a server without the table
  const h = { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...headers };
  for (const k of Object.keys(h)) if (h[k] == null) delete h[k];
  const res = await fetch(dev.base + '/api/order', { method, headers: h, body: method === 'POST' ? (raw ?? JSON.stringify(body)) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, headers: res.headers };
}
const refused = async (status, body, opts) => {
  const r = await post(body, opts);
  assert.equal(r.status, status, JSON.stringify(r.json));
  assert.equal(r.json.ok, false);
  assert.equal(typeof r.json.error, 'string');
  assert.equal(mails.length, 0, 'no mail on a refusal');
  return r;
};
// The limits are counted with more orders at once than there is stock: for these the table `taken` is away, so no order takes stock (the "no database" case).
async function stockUntouched(dev, fn) {
  sql(dev, 'ALTER TABLE taken RENAME TO taken_away');
  try { return await fn(); } finally { sql(dev, 'ALTER TABLE taken_away RENAME TO taken'); }
}
let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   - ' + name); } catch (e) { failures.push(name); console.log('FAIL - ' + name + '\n' + (e.stack || e)); }
}

// ---- tests ----
await test('valid order with an email: order mail to the owner and a confirmation to the buyer, server prices', async () => {
  const NOTE = 'Leave it with the SECRETNOTE doorman\n.a line that starts with a dot';
  const r = await post(order({ email: 'buyer@buyers.test', note: NOTE, items: [line80(), line85()] }));
  assert.deepEqual([r.status, r.json], [200, { ok: true }]);
  assert.equal(mails.length, 2);
  const [toOwner, toBuyer] = mails;
  const l80 = `- [80%] ${both.name.trim()} x 2: ${usd(price(both, 0.8))} each = ${usd(price(both, 0.8) * 2)}`;
  const l85 = `- [85%] ${alone.name.trim()} x 1: ${usd(price(alone, 0.85))} each = ${usd(price(alone, 0.85))}`;
  console.log('       ' + l80 + '\n       ' + l85);

  assert.deepEqual([toOwner.from, toOwner.to], [FROM, [OWNER]]);
  assert.equal(toOwner.headers.subject, 'Pokemon order: Ash Ketchum');
  assert.equal(toOwner.headers.from, FROM);
  assert.equal(toOwner.headers['reply-to'], 'buyer@buyers.test');
  for (const want of ['Name: Ash Ketchum', 'Phone: (555) 010-0199', 'Email: buyer@buyers.test', 'Note: ' + NOTE, l80, l85]) assert.ok(toOwner.body.includes(want), 'order mail lacks: ' + want);

  assert.deepEqual([toBuyer.from, toBuyer.to], [FROM, ['buyer@buyers.test']]);
  assert.equal(toBuyer.headers.from, FROM);
  assert.equal(toBuyer.headers['auto-submitted'], 'auto-generated');
  assert.equal(toBuyer.headers['reply-to'], FROM); // a buyer's reply goes to the order mailbox, the owner's reply (above) to the buyer
  console.log(`       Reply-To in the order mail: ${toOwner.headers['reply-to']} | Reply-To in the buyer confirmation: ${toBuyer.headers['reply-to']}`);
  assert.equal(toBuyer.body, BUYER_MAIL([l80, l85, '', 'Total: ' + usd(Math.round((price(both, 0.8) * 2 + price(alone, 0.85)) * 100) / 100)])); // the whole text
  assert.equal(toBuyer.headers.subject, 'Your Pokemon order');
  assert.ok(!/Ash|Ketchum/.test(toBuyer.raw), "the buyer's name must not be in the confirmation");
  assert.ok(!toBuyer.body.includes('SECRETNOTE') && !toBuyer.raw.includes('SECRETNOTE'), 'the note must not reach the buyer');
  assert.ok(!toBuyer.raw.includes(OWNER), "the owner's address must not reach the buyer");
  assert.ok(!toBuyer.raw.includes('010-0199'));
  // plain text only: one text/plain part, no HTML, and one file, the order as a CSV
  for (const m of mails) {
    assert.equal(m.parts, 1);
    assert.match(m.partType, /^text\/plain/);
    assert.ok(!/text\/html/i.test(m.raw));
    assert.deepEqual(m.raw.match(/Content-Disposition:[^\r]*/gi).map((d) => d.replace(/[0-9a-f]{8}/, 'N')), ['Content-Disposition: attachment; filename="order-N.csv";']);
  }
});

await test('no email: one mail only, no Reply-To', async () => {
  const r = await post(order());
  assert.deepEqual([r.status, r.json], [200, { ok: true }]);
  assert.equal(mails.length, 1);
  assert.deepEqual(mails[0].to, [OWNER]);
  assert.equal(mails[0].headers['reply-to'], undefined);
  assert.ok(mails[0].body.includes('Email: (none given)'));
});

await test('honeypot filled: 200 and zero mails (even with an email and a bad item)', async () => {
  for (const website of ['http://spam.example', ' ', 0, ['x'], { a: 1 }, null]) {
    const r = await post(order({ website, email: 'victim@buyers.test', items: [line80({ name: 'nope' })] }));
    assert.deepEqual([r.status, r.json], [200, { ok: true }], JSON.stringify(website));
    assert.equal(mails.length, 0);
  }
});

await test('a product name not in the snapshot: 400 and zero mails', async () => {
  await refused(400, order({ email: 'buyer@buyers.test', items: [line80({ name: 'Totally Invented Booster Box' })] }));
  await refused(400, order({ items: [line80({ name: both.name.trim().toUpperCase() })] }));                 // another case
  await refused(400, order({ items: [line80({ name: both.name.trim().slice(0, -3) })] }));                  // a prefix of a real name
  await refused(400, order({ items: [line80({ name: both.name.trim() + ' and more' })] }));                 // a real name inside a longer one
  await refused(400, order({ items: [line80({ name: alone.name })] }));                                      // real, but in the other list
  await refused(400, order({ items: [line80({ name: both.name.trim() + '\u200b' })] }));                    // zero-width character
  await refused(400, order({ items: [line80({ name: 42 })] }));
});

await test('portfolio and tab: only the two lists, and the tab must be the list\'s own', async () => {
  await refused(400, order({ items: [line80({ portfolio: 'Personal collection' })] }));
  await refused(400, order({ items: [line80({ portfolio: '__proto__' })] }));
  await refused(400, order({ items: [line80({ portfolio: 'constructor' })] }));
  await refused(400, order({ items: [line80({ tab: '85%' })] }));
  await refused(400, order({ items: [line80({ portfolio: 'Pops min 80% ' })] }));
});

await test('qty: an integer from 1 to the stock in the snapshot', async () => {
  for (const qty of [both.qty + 1, 0, -1, 1.5, '2', null, 1e9]) await refused(400, order({ items: [line80({ qty })] }));
  const r = await post(order({ items: [line80({ qty: both.qty })] }));
  assert.equal(r.status, 200);
  assert.ok(mails[0].body.includes(` x ${both.qty}: `));
});

await test('lines: none, more than 60, a duplicate, or not a list: 400', async () => {
  await refused(400, order({ items: [] }));
  await refused(400, order({ items: 'x' }));
  await refused(400, order({ items: [null] }));
  await refused(400, order({ items: [line80(), line80({ qty: 1 })] }));
  await refused(400, order({ items: [line80(), line80({ name: both.name.trim() })] }));                      // same product, trimmed
  await refused(400, order({ items: Array.from({ length: 61 }, () => line80()) }));
});

await test('stock changed since the page was opened: the same lines as before are refused, in words that say to reload', async () => {
  const GONE = 'A product in the order is not on the list now. The stock has changed since the page was opened: reload the page to see what is left.';
  const LESS = 'A quantity is more than what is in stock now. The stock has changed since the page was opened: reload the page to see what is left.';
  const l = (name, qty = 1) => ({ tab: '80%', portfolio: 'Pops min 80%', name, qty, priceEach: 1 });
  for (const [dev, items, want] of [
    [main, [line80({ name: 'Totally Invented Booster Box' })], GONE], [main, [line80({ name: alone.name })], GONE],
    [main, [line80(), line85({ name: 'Gone since this morning' })], GONE], [alt, [l('Twin')], GONE],
    ...[both.qty + 1, 0, -1, 1.5, '2', null].map((qty) => [main, [line80({ qty })], LESS]),
    [main, [line85(), line80({ qty: both.qty + 1 })], LESS], [alt, [l('Gone')], LESS], [alt, [l('Alone', 4)], LESS],
  ]) assert.equal((await refused(400, order({ items }), { dev })).json.error, want, JSON.stringify(items));
  // Accepted as before: the whole stock, and every line in stock.
  for (const items of [[line80({ qty: both.qty })], [line80(), line85()]]) assert.equal((await post(order({ items }))).status, 200);
});

await test('a tampered priceEach and product text are ignored: the mails show the server price and name', async () => {
  const r = await post(order({ email: 'cheap@buyers.test', items: [line80({ priceEach: 0.01, name: '  ' + both.name.trim() + '   ', extra: 'CLIENTTEXT http://evil.example' })] }));
  assert.equal(r.status, 200);
  assert.equal(mails.length, 2);
  for (const m of mails) {
    assert.ok(m.body.includes(`- [80%] ${both.name.trim()} x 2: ${usd(price(both, 0.8))} each = ${usd(price(both, 0.8) * 2)}`));
    assert.ok(!m.body.includes('0.01') && !m.raw.includes('CLIENTTEXT') && !m.raw.includes('evil.example'));
  }
});

await test('CR or LF (or any control character) in name, phone or email: 400', async () => {
  await refused(400, order({ name: 'Ash\r\nBcc: victim@buyers.test' }));
  await refused(400, order({ name: 'Ash\nKetchum' }));
  await refused(400, order({ name: 'Ash\rKetchum' }));
  await refused(400, order({ name: 'Ash\u2028Ketchum' }));
  await refused(400, order({ email: 'buyer@buyers.test\r\nBcc: victim@buyers.test' }));
  await refused(400, order({ email: 'buyer@buyers.test\n' }));
  await refused(400, order({ email: '\nbuyer@buyers.test' }));
  await refused(400, order({ phone: '555 010 0199\r\nX-Evil: 1' }));
  await refused(400, order({ name: 'Ash\u0000Ketchum' }));
});

await test('name: required, 80 at most, and nothing that can become a link in the buyer\'s mail', async () => {
  for (const name of ['', '   ', 'x'.repeat(81), 'http://x', 'http://evil.example', 'evil.example/path', 'visit evil.com', 'a@b.co', 'a@evil.example', 'www.evil', 'WWW.Evil shop', 'Shop.Cards', 'Bob.com', 'St.Pete Bob', 'Bob \u201cwww.x\u201d', 'http\uff1a//x', 'Bob:\uff0f\uff0fx', 'Bob \uff20 x', 'Bob \ufe6b x',
    '\uff57\uff57\uff57\uff0e\uff45\uff56\uff49\uff4c\uff0e\uff45\uff58\uff41\uff4d\uff50\uff4c\uff45', 'visit evil\uff0ecom', // fullwidth forms fold to the plain ones first
    'Ash <b>', 'Ash = you', 'Ash [x]', 'Ash_K', 'Ash * K', '. , -', '(&)', 'Ash\u200bKetchum', 7, null, undefined]) {
    await refused(400, order({ name, email: 'buyer@buyers.test' }));
  }
  let n = 0;
  for (const name of ['Ash 2', 'Mary (Mom)', 'J&J Cards', "Card Shop #4 / Bay 2 + more!", 'Jos\u00e9 \u5c71\u7530', 'A.J. Smith', '\u5c71'.repeat(80), 'Ash: 4', 'Ash "Q"']) {
    const r = await post(order({ name, email: `store${++n}@buyers.test` }));
    assert.equal(r.status, 200, name);
    assert.equal(mails.length, 2, name);
    assert.equal(mails[0].headers.subject, 'Pokemon order: ' + name); // non-ASCII subjects arrive as an encoded word and decode back
    assert.ok(mails[1].body.startsWith('Hi,\n\nThanks for your order.'), mails[1].body);
  }
  const r = await post(order({ name: "  J.R. O'Brien-Smith,  Jr.  ", email: 'jr@buyers.test' }));
  assert.equal(r.status, 200);
  assert.equal(mails[0].headers.subject, "Pokemon order: J.R. O'Brien-Smith, Jr.");
  assert.ok(mails[1].body.startsWith('Hi,\n') && !mails[1].raw.includes('Brien'));
});

await test('store: in the order mail right under Name and in the subject; the buyer mail is unchanged', async () => {
  const r = await post(order({ name: 'Mary', store: 'J&J Cards', email: 'mary@buyers.test' }));
  assert.deepEqual([r.status, r.json], [200, { ok: true }]);
  assert.equal(mails.length, 2);
  const [toOwner, toBuyer] = mails;
  assert.equal(toOwner.headers.subject, 'Pokemon order: J&J Cards (Mary)');
  assert.ok(toOwner.body.includes('\nName: Mary\nStore: J&J Cards\nPhone: '), toOwner.body);
  const l = `- [80%] ${both.name.trim()} x 2: ${usd(price(both, 0.8))} each = ${usd(price(both, 0.8) * 2)}`;
  assert.equal(toBuyer.body, BUYER_MAIL([l, '', 'Total: ' + usd(price(both, 0.8) * 2)]));
  assert.equal(toBuyer.headers.subject, 'Your Pokemon order');
  assert.ok(!/J&J|Cards|Mary/.test(toBuyer.raw), 'the store name must not be in the confirmation');
  let n = 0;
  for (const [store, want] of [['Tampa Bay Card Co.', 'Tampa Bay Card Co.'], ['Mary (Mom)', 'Mary (Mom)'], ['Card Shop #4 / Bay 2 + more!', 'Card Shop #4 / Bay 2 + more!'],
    ['Jos\u00e9 \u5c71\u7530', 'Jos\u00e9 \u5c71\u7530'], ['\u5c71'.repeat(80), '\u5c71'.repeat(80)], ['  J&J   Cards  ', 'J&J Cards'], ['\uff2a\uff06\uff2a Cards', 'J&J Cards']]) {
    const r = await post(order({ name: '\u5c71'.repeat(80), store, email: `shop${++n}@buyers.test` }));
    assert.equal(r.status, 200, store);
    assert.equal(mails[0].headers.subject, `Pokemon order: ${want} (${'\u5c71'.repeat(80)})`);
    assert.ok(mails[0].body.includes('\nStore: ' + want + '\n'), mails[0].body);
    assert.ok(mails[1].body.startsWith('Hi,\n\nThanks for your order.') && !mails[1].body.includes(want));
  }
});

await test('store: refused like the name (empty, too long, links, @, other characters, control characters, not text)', async () => {
  for (const store of ['', '   ', 'x'.repeat(81), 'http://x', 'https://PokeShop.com', 'a@b.co', 'Cards @ Tampa', 'www.evil', 'WWW.PokeShop.com', 'Cards \u201cwww.x\u201d',
    'http\uff1a//x', 'http\ufe55\uff0f/x', '\uff57\uff57\uff57\uff0ePokeShop.com', 'www\u2024PokeShop.com', 'Cards \uff20 Tampa', 'Cards \ufe6b Tampa', 'Ash <b>', 'Cards\u00a9', 'Ash_K', 'Cards \ud83d\udd25', '(&)', 'J&J\u200bCards', 'J&J\r\nBcc: victim@buyers.test', 'J&J\nCards', 'J&J\u2028Cards', 'J&J\u0000Cards', 'J&J\u0085Cards', 7, null, true, ['J&J'], { a: 1 }]) {
    const r = await refused(400, order({ name: 'Mary', store, email: 'buyer@buyers.test' }));
    assert.match(r.json.error, /^[Ss]tore/, JSON.stringify(store) + ' ' + r.json.error);
  }
  assert.equal((await refused(400, order({ store: '' }))).json.error, 'Store name is required, 80 characters at most');
  assert.equal((await refused(400, order({ store: '(&)' }))).json.error, 'Store name: letters, numbers, spaces and \' " . , : - ( ) & / # + ! \u00ae only');
  assert.equal((await refused(400, order({ store: 'www.PokeShop.com' }))).json.error, 'Store name: no www. or ://');
  assert.equal((await refused(400, order({ name: 'Bob.com', store: 'PokeShop.com' }))).json.error, 'Name: no links or email addresses, and put a space after a period');
  for (const store of ['J&J\r\nCards', 'Haven: "N"\u00ae\r\nBcc: victim']) assert.equal((await refused(400, order({ store }))).json.error, 'store has a character that is not allowed');
});

await test('store: real store names are taken and reach the owner\'s mail and its subject; the buyer mail holds no store or name text', async () => {
  let n = 0;
  for (const [store, want = store] of [['Cards \u2018n\u2019 More', "Cards 'n' More"], ['Cards \u201cN\u201d Collectibles', 'Cards "N" Collectibles'], ['The Card Vault \u2013 Clearwater', 'The Card Vault - Clearwater'],
    ['The Card Vault \u2014 Clearwater', 'The Card Vault - Clearwater'], ['Game Haven: St Pete'], ["Dragon's Lair Comics & Fantasy\u00ae"], ['PokeShop.com'], ['St.Pete Comics'], ['Bob\u2019s Cards', "Bob's Cards"], ['Haven: "N" \u00ae']]) {
    const r = await post(order({ name: 'Zelda', store, email: `real${++n}@buyers.test` }));
    assert.deepEqual([r.status, r.json], [200, { ok: true }], store);
    assert.equal(mails.length, 2, store);
    const [toOwner, toBuyer] = mails;
    assert.equal(toOwner.headers.subject, `Pokemon order: ${want} (Zelda)`);
    assert.ok(toOwner.body.includes(`\nName: Zelda\nStore: ${want}\nPhone: `), toOwner.body);
    const l = `- [80%] ${both.name.trim()} x 2: ${usd(price(both, 0.8))} each = ${usd(price(both, 0.8) * 2)}`;
    assert.equal(toBuyer.body, BUYER_MAIL([l, '', 'Total: ' + usd(price(both, 0.8) * 2)]));
    assert.equal(toBuyer.headers.subject, 'Your Pokemon order');
    for (const part of [store, want, 'Zelda']) assert.ok(!toBuyer.raw.includes(part), 'the confirmation holds: ' + part);
  }
});

await test('no store key at all (a page left open across this release): accepted, "Store: (not given)", the subject as before', async () => {
  const old = order({ email: 'old@buyers.test' });
  assert.equal(Object.hasOwn(old, 'store'), false);
  const r = await post(old);
  assert.deepEqual([r.status, r.json], [200, { ok: true }]);
  assert.equal(mails.length, 2);
  assert.equal(mails[0].headers.subject, 'Pokemon order: Ash Ketchum');
  assert.ok(mails[0].body.includes('\nName: Ash Ketchum\nStore: (not given)\nPhone: '), mails[0].body);
  assert.ok(mails[1].body.startsWith('Hi,\n\nThanks for your order.'));
});

await test('the buyer confirmation holds no part of the name: a name that reads as a message with a phone number', async () => {
  const name = 'Your account is locked! Call +1 (900) 555-0199 to verify';
  const r = await post(order({ name, email: 'victim2@buyers.test' }));
  assert.equal(r.status, 200);
  assert.equal(mails.length, 2);
  const [toOwner, toBuyer] = mails;
  assert.equal(toOwner.headers.subject, 'Pokemon order: ' + name); // the owner still sees it
  assert.ok(toOwner.body.includes('Name: ' + name));
  const l = `- [80%] ${both.name.trim()} x 2: ${usd(price(both, 0.8))} each = ${usd(price(both, 0.8) * 2)}`;
  assert.equal(toBuyer.body, BUYER_MAIL([l, '', 'Total: ' + usd(price(both, 0.8) * 2)]));
  assert.equal(toBuyer.headers.subject, 'Your Pokemon order');
  assert.equal(toBuyer.body.split('\n')[0], 'Hi,'); // the greeting never carries the name
  // Searched: the Subject value and the decoded body, the text a buyer reads. Not the generated headers: the library's random
  // hex boundary (Content-Type) and Message-ID hold "900" or "555" by chance in some runs, which failed this case falsely.
  const all = toBuyer.headers.subject + '\n' + toBuyer.body;
  for (const part of ['account', 'locked', 'Call', '+1', '900', '555', '0199', 'verify']) assert.ok(!all.includes(part), 'the confirmation holds: ' + part);
  // The headers that hold an address are fixed or the buyer's own address, so none carries the name either.
  assert.deepEqual([toBuyer.headers.from, toBuyer.headers.to, toBuyer.headers['reply-to']], [FROM, 'victim2@buyers.test', FROM]);
  console.log('       buyer confirmation for that name: subject ' + JSON.stringify(toBuyer.headers.subject) + ', first line ' + JSON.stringify(toBuyer.body.split('\n')[0]));
});

await test('email: one strict address, 120 at most', async () => {
  for (const email of ['a@buyers.test, b@buyers.test', 'a@buyers.test;b@buyers.test', '<a@buyers.test>', 'A <a@buyers.test>', 'a b@buyers.test', 'a@buyers', 'a@buyers..test',
    '.a@buyers.test', 'a.@buyers.test', '"a"@buyers.test', 'a@-buyers.test', 'a@buyers.test.', 'a@@buyers.test', 'a@buyers.test?subject=x', 'a%0Ab@buyers.test\u200b', ' a@buyers.test',
    'a'.repeat(64) + '@' + 'b'.repeat(52) + '.test', 5, ['a@buyers.test'], 'a%x.zz@b.co', 'a%b@buyers.test', '%@buyers.test']) { // no "%" in an address
    await refused(400, order({ email }));
  }
});

await test('phone and note limits', async () => {
  for (const phone of ['', '555-0100', '1'.repeat(26), '555 010 0199 call me', 5550100199, undefined]) await refused(400, order({ phone }));
  await refused(400, order({ note: 'x'.repeat(501) }));
  await refused(400, order({ note: 5 }));
  const r = await post(order({ note: 'line one\r\nline two\u0007 http://note.example' }));
  assert.equal(r.status, 200);
  assert.ok(mails[0].body.includes('Note: line one\nline two  http://note.example'), mails[0].body);
});

await test('only POST (and OPTIONS), only the site\'s origins, only JSON, 20 KB at most', async () => {
  for (const method of ['PUT', 'DELETE', 'HEAD']) {
    const r = await post(null, { method });
    assert.equal(r.status, 405, method);
    assert.equal(mails.length, 0);
  }
  const pre = await post(null, { method: 'OPTIONS' });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
  // the function's own origin (the project's pages.dev address, here the dev server) is allowed; any other origin is not
  assert.equal((await post(order(), { headers: { Origin: main.base } })).status, 200);
  assert.equal(mails.length, 1);
  const other = await post(null, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
  for (const Origin of ['https://evil.example', 'https://pokemon.rahimkapadia.com.evil.example', 'http://pokemon.rahimkapadia.com', 'https://POKEMON.rahimkapadia.com/', 'null',
    main.base + '.evil.example', 'https://other-project.pages.dev']) { // (the local dev proxy rewrites the scheme of an Origin on its own host, so http-versus-https of the own origin is not testable here)
    const r = await refused(403, order(), { headers: { Origin } });
    assert.equal(r.headers.get('access-control-allow-origin'), null);
  }
  await refused(403, order(), { headers: { Origin: null } }); // no Origin header at all
  await refused(415, order(), { headers: { 'Content-Type': 'text/plain' } });
  await refused(415, order(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  await refused(413, order({ note: '' }), { raw: JSON.stringify({ ...order(), pad: 'x'.repeat(21 * 1024) }) });
  await refused(400, null, { raw: '{"name": "Ash"' });
  await refused(400, null, { raw: '[]' });
  await refused(400, null, { raw: 'null' });
  await refused(400, null, { raw: '"text"' });
});

await test('rate limit: the 6th order from one IP inside the hour is refused with 429; another IP still gets through', async () => {
  const ip = freshIp();
  for (let i = 1; i <= 5; i++) assert.equal((await post(order(), { ip })).status, 200, 'order ' + i);
  const r = await refused(429, order({ email: 'buyer@buyers.test' }), { ip });
  assert.match(r.json.error, /from this connection/);
  await refused(429, order(), { ip });
  assert.equal((await post(order())).status, 200);
});

await test('rate limit: the 4th order in a day for one buyer email is refused, whatever the IP', async () => {
  for (let i = 1; i <= 3; i++) assert.equal((await post(order({ email: 'Target@buyers.test' }))).status, 200);
  const r = await refused(429, order({ email: 'target@buyers.test' }));
  assert.match(r.json.error, /for this email/);
});

await test('rate limit: the buyer-email count ignores a +tag (not dots); the mail still goes to the address as given', async () => {
  assert.deepEqual(['Tag+1@Buyers.test', 'tag+a+b@buyers.test', 'tag@buyers.test', 't.ag@buyers.test'].map(rateEmail), ['tag@buyers.test', 'tag@buyers.test', 'tag@buyers.test', 't.ag@buyers.test']);
  for (const email of ['plus@buyers.test', 'plus+1@buyers.test', 'Plus+two@buyers.test']) {
    assert.equal((await post(order({ email }))).status, 200, email);
    assert.deepEqual(mails.map((m) => m.to), [[OWNER], [email]]);
  }
  await refused(429, order({ email: 'plus+3@buyers.test' }));
  assert.equal((await post(order({ email: 'pl.us@buyers.test' }))).status, 200); // another mailbox
});

await test('rate limit: IPv6 counts by /64, IPv4 whole, an IPv4-mapped address as its IPv4', async () => {
  assert.deepEqual(['2001:db8:1:2::1', '2001:DB8:1:2:ffff:ffff:ffff:ffff', '2001:db8::1', '2001:db8:1::2:1', '::1', '::', '2001:db8:1:2:3:4:5:6', '::ffff:1.2.3.4', '::FFFF:102:304', '64:ff9b::1.2.3.4', '1.2.3.4',
    'unknown', '2001:db8:::1', '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7::8', 'g::1', '12345::1'].map(rateIp),
  ['2001:db8:1:2::/64', '2001:db8:1:2::/64', '2001:db8:0:0::/64', '2001:db8:1:0::/64', '0:0:0:0::/64', '0:0:0:0::/64', '2001:db8:1:2::/64', '1.2.3.4', '1.2.3.4', '64:ff9b:0:0::/64', '1.2.3.4',
    'unknown', '2001:db8:::1', '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7::8', 'g::1', '12345::1']); // the last six are not addresses and stay as they are
  const go = async (ip) => (await post(order(), { dev: v6, ip })).status;
  const seven = [];
  for (let i = 1; i <= 7; i++) seven.push(await go('2001:db8:1:2::' + i));
  console.log('       7 orders from 7 addresses of 2001:db8:1:2::/64: ' + seven.join(' '));
  assert.deepEqual(seven, [200, 200, 200, 200, 200, 429, 429]);
  assert.equal(await go('2001:DB8:1:2:aaaa:bbbb:cccc:dddd'), 429);  // the same /64 written in full and in capitals
  assert.equal(await go('2001:db8:1:3::1'), 200);                   // another /64 has its own count
  assert.equal(await go('2001:db8:1::2:1'), 200);                   // "::" inside the first four groups: this is 2001:db8:1:0::/64
  for (let i = 0; i < 5; i++) assert.equal(await go('192.0.2.77'), 200);
  assert.equal(await go('::ffff:192.0.2.77'), 429);                 // IPv4-mapped: the same count as the IPv4 address
  assert.equal(await go('::ffff:c000:24d'), 429);                   // the same address in hex groups
  assert.equal(await go('192.0.2.78'), 200);                        // IPv4 is not grouped
  for (let i = 0; i < 5; i++) assert.equal(await go('2001:db8::' + (i + 1)), 200);
  assert.equal(await go('2001:db8:0:0:5::9'), 429);
  assert.equal(await go('::1'), 200);                               // 0:0:0:0::/64, not 2001:db8:0:0::/64
});

await test('burst: 20 orders at once from one IP, five are accepted and fifteen get 429', async () => {
  const ip = freshIp();
  mails.length = 0;
  const statuses = (await stockUntouched(main, () => Promise.all(Array.from({ length: 20 }, () => post(order(), { ip, keep: true }))))).map((r) => r.status);
  const count = (s) => statuses.filter((x) => x === s).length;
  console.log(`       20 at once from one IP: ${count(200)} x 200, ${count(429)} x 429, mails ${mails.length}`);
  assert.deepEqual([count(200), count(429), mails.length], [5, 15, 5]);
});

await test('the order mail fails: 502 and no confirmation', async () => {
  rejectRcpt.add(OWNER);
  try { await refused(502, order({ email: 'buyer2@buyers.test' })); } finally { rejectRcpt.clear(); }
});

await test('the order mail succeeds and the confirmation fails: still 200, one mail', async () => {
  rejectRcpt.add('bounce@buyers.test');
  try {
    const r = await post(order({ email: 'bounce@buyers.test' }));
    assert.deepEqual([r.status, r.json], [200, { ok: true }]);
    assert.deepEqual(mails.map((m) => m.to), [[OWNER]]);
  } finally { rejectRcpt.clear(); }
});

await test('rate store unavailable: the order still reaches the owner, no confirmation goes to the buyer', async () => {
  const ip = freshIp();
  for (let i = 0; i < 7; i++) { // no limit either: the store cannot count
    const r = await post(order({ email: 'buyer3@buyers.test' }), { dev: noStore, ip });
    assert.deepEqual([r.status, r.json], [200, { ok: true }]);
    assert.deepEqual(mails.map((m) => m.to), [[OWNER]]);
    assert.ok(mails[0].body.includes('Buyer confirmation: not sent'));
  }
  assert.match(noStore.log, /rate store unavailable/);
});

await test('missing secrets: 500 with a clear error and zero mails (none set, as on the first deploy, then each one alone)', async () => {
  for (const dev of [noSecrets, ...unset]) {
    const r = await refused(500, order({ email: 'buyer4@buyers.test' }), { dev });
    assert.deepEqual(r.json, { ok: false, error: 'Order mail is not set up' });
  }
  console.log('       answer with no secret set: 500 ' + JSON.stringify((await post(order(), { dev: noSecrets })).json));
});

await test('TLS from the start is checked: a runtime that does not trust the catcher\'s certificate sends nothing (502)', async () => {
  await refused(502, order({ email: 'buyer5@buyers.test' }), { dev: noTrust });
  for (let i = 0; i < 40 && !/order mail failed/.test(noTrust.log); i++) await new Promise((ok) => setTimeout(ok, 100)); // the log arrives after the answer
  console.log('       ' + (noTrust.log.match(/TLS handshake failed[^\n\u001b]*/) || ['(no TLS line in the log)'])[0]);
  assert.match(noTrust.log, /TLS handshake failed: invalid peer certificate/);
  assert.match(noTrust.log, /order mail failed/);
});

await test('a second snapshot (made here): Collectr alone, no price or a price of 0, two rows with one name', async () => {
  const send = async (items) => (await post(order({ items }), { dev: alt })).status;
  const l = (name, portfolio = 'Pops min 80%', qty = 1) => ({ tab: portfolio.slice(-3), portfolio, name, qty, priceEach: 1 });
  assert.equal(await send([l('Both'), l('Cent'), l('Alone'), l('Both', 'Pops min 85%'), l('Half')]), 200);
  const body = mails[0].body;
  for (const want of ['- [80%] Both x 1: $96.50 each = $96.50',     // 120.63 x 0.80 = 96.504
    '- [80%] Cent x 1: $8.01 each = $8.01',                          // from the unrounded average 10.015, not from 10.02
    '- [80%] Alone x 1: $97.66 each = $97.66',                       // TCGplayer missing: Collectr alone
    '- [85%] Both x 1: $102.54 each = $102.54',                      // 120.63 x 0.85 = 102.5355
    '- [80%] Half x 1: $19.31 each = $19.31',                        // average 24.135 is the float 24.134999...
    'Total: $324.02']) assert.ok(body.split('\n').includes(want), want + '\n' + body);
  // No Collectr market, a market of 0 and a price that rounds to 0 cents: not in the store, so refused like a product that is gone, also beside one that is there.
  for (const name of ['Dash', 'Zero', 'Speck']) for (const items of [[l(name)], [l('Both'), l(name)]]) {
    assert.match((await refused(400, order({ items, email: 'none@buyers.test' }), { dev: alt })).json.error, /^A product in the order is not on the list now\. The stock has changed/, name);
  }
  assert.equal(await send([l('Twin')]), 400);                        // two rows share the name: refused, not guessed
  assert.equal(await send([l('Gone')]), 400);                        // stock 0
  assert.equal(await send([l('Mine', 'Personal collection')]), 400); // a portfolio that is not one of the two
  assert.equal(mails.length, 0);
});

await test('total limit: 100 orders a day over all buyers; one was counted above, so of 105 at once from 105 IPs 99 pass', async () => {
  mails.length = 0;
  const l = { tab: '80%', portfolio: 'Pops min 80%', name: 'Both', qty: 1 };
  const answers = await stockUntouched(alt, () => Promise.all(Array.from({ length: 105 }, (x, i) => post(order({ items: [l] }), { dev: alt, ip: '198.51.100.' + i, keep: true }))));
  const count = (s) => answers.filter((r) => r.status === s).length;
  console.log(`       105 at once from 105 IPs after 1 counted order: ${count(200)} x 200, ${count(429)} x 429, mails ${mails.length}`);
  assert.deepEqual([count(200), count(429), mails.length], [99, 6, 99]);
  assert.match(answers.find((r) => r.status === 429).json.error, /Too many orders today/);
});

const part = (name, qty, portfolio = 'Pops min 80%') => ({ tab: portfolio.slice(-3), portfolio, name, qty, priceEach: 1 });
const over = part('Over', 1, 'Pops min 85%'), dollars = (x) => '$' + x.toLocaleString('en-US');
for (const x of MINIMUMS) await test(`minimum ${dollars(x)}: a cent under is refused, exactly and a cent over pass, by the server's own prices; a refusal mails and counts nothing`, async () => {
  const dev = await startDev({ root: copyProject('min-' + x, x, limitStock(x)) });
  try {
    const ip = freshIp(), email = 'limit@buyers.test';
    const words = (c) => `The minimum order is ${dollars(x)}. This order comes to ${usd(c)}.`;
    for (const [items, comes] of [[[part('Half', 1), part('Under', 1)], x - 0.01], [[part('Half', 1)], x / 2], [[over], x / 2 + 0.01],
      [[{ ...part('Half', 1), priceEach: x * 9, cents: x * 900 }], x / 2], [[{ ...part('Half', 1), total: x * 9 }], x / 2]]) { // prices and totals in the request are never read
      assert.equal((await refused(400, { ...order({ items, email }), total: x * 9, minimum: 0 }, { dev, ip })).json.error, words(comes), JSON.stringify(items));
    }
    // The checks of the lines come first, with their own words.
    assert.match((await refused(400, order({ items: [part('Half', 4)], email }), { dev, ip })).json.error, /^A quantity is more than what is in stock now/);
    for (const name of ['Dash', 'Zero']) assert.match((await refused(400, order({ items: [part('Half', 2), part(name, 1)], email }), { dev, ip })).json.error, /^A product in the order is not on the list now/);
    // 8 refusals above, and the count is still at 0: five orders pass for the connection and three of them for the email.
    for (const [k, [items, total]] of [[[part('Half', 2)], x], [[part('Half', 1), over], x + 0.01], [[part('Half', 1), part('Under', 1), over], x * 1.5], [[part('Half', 3)], x * 1.5], [[part('Half', 2)], x]].entries()) {
      const r = await post(order({ items, email: k < 3 ? email : '' }), { dev, ip });
      assert.deepEqual([r.status, r.json, mails.length], [200, { ok: true }, k < 3 ? 2 : 1], JSON.stringify(items));
      for (const m of mails) assert.ok(m.body.includes('Total: ' + usd(total)), m.body);
    }
    await refused(429, order({ items: [part('Half', 2)] }), { dev, ip });
  } finally { dev.stop(); }
});

await test('the whole stock is worth less than the minimum: an order of all of it passes, nothing smaller', async () => {
  const x = MINIMUM, dev = await startDev({ root: copyProject('min-all', x, smallStock(x)) });
  try {
    const eighth = (n) => part('Eighth', n, 'Pops min 85%'), all = [part('Half', 1), eighth(2)]; // the two with no price and the two with one name are not in it
    for (const [items, comes] of [[[all[0]], x / 2], [[eighth(2)], x / 4], [[all[0], eighth(1)], x * 0.625]]) {
      assert.equal((await refused(400, order({ items }), { dev })).json.error, `The minimum order is ${dollars(x)}. All our stock together is less, so an order has to take all of it. This order comes to ${usd(comes)}.`);
    }
    assert.equal((await post(order({ items: all }), { dev })).status, 200);
    assert.ok(mails.length === 1 && mails[0].body.includes('Total: ' + usd(x * 0.75)));
  } finally { dev.stop(); }
});

await test('what is left after an open order is worth less than the minimum: an order of all that is left passes, nothing smaller', async () => {
  const x = MINIMUM, dev = await startDev({ root: copyProject('min-left', x, limitStock(x)) });
  try {
    assert.equal((await post(order({ items: [part('Half', 2), over] }), { dev })).status, 200); // leaves one Half and Under: a cent under the minimum
    const rest = [part('Half', 1), part('Under', 1)];
    assert.equal((await refused(400, order({ items: [rest[0]] }), { dev, taken: true })).json.error, `The minimum order is ${dollars(x)}. All our stock together is less, so an order has to take all of it. This order comes to ${usd(x / 2)}.`);
    assert.equal((await post(order({ items: rest }), { dev, taken: true })).status, 200);
    assert.ok(mails.length === 1 && mails[0].body.includes('Total: ' + usd(x - 0.01)));
  } finally { dev.stop(); }
});

await test('the project as it is, real minimum and real snapshot: an order that reaches it passes, its cheapest product alone does not', async () => {
  const dev = await startDev();
  try {
    const rows = page.PORTFOLIOS.flatMap((t) => { const items = snapshot.portfolios.find((p) => p.name === t.name).items; return items.filter((i) => i.qty > 0 && items.filter((j) => j.name.trim() === i.name.trim()).length === 1).map((i) => [part(i.name, i.qty, t.name), Math.round(price(i, t.rate) * 100)]); });
    const worth = rows.reduce((s, [l, c]) => s + c * l.qty, 0);
    const items = []; let sum = 0;
    for (const [l, c] of rows) if (sum < MINIMUM * 100 || worth < MINIMUM * 100) { items.push(l); sum += c * l.qty; }
    const r = await post(order({ items, email: 'real@buyers.test' }), { dev });
    assert.deepEqual([r.status, r.json, mails.length], [200, { ok: true }, 2]);
    assert.ok(mails[0].body.includes('Total: ' + usd(sum / 100)), mails[0].body);
    const [least, c] = rows.reduce((a, b) => (b[1] < a[1] ? b : a));
    if (c < MINIMUM * 100 && rows.length > 1) await refused(400, order({ items: [{ ...least, qty: 1 }] }), { dev });
    console.log(`       real minimum ${dollars(MINIMUM)}, stock worth ${usd(worth / 100)}: an order of ${usd(sum / 100)} passed, one of ${usd(c / 100)} did not`);
  } finally { dev.stop(); }
});

await test('every row: the price the page shows equals the price in the function\'s mail', async () => {
  let rows = 0;
  let differences = 0;
  for (const tab of page.PORTFOLIOS) {
    const items = snapshot.portfolios.find((p) => p.name === tab.name).items;
    const r = await post(order({ items: items.map((it) => ({ tab: tab.label, portfolio: tab.name, name: it.name, qty: 1 })) }));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const got = mails[0].body.split('\n').filter((l) => l.startsWith('- ['));
    assert.equal(got.length, items.length);
    items.forEach((it, i) => {
      const shown = page.money(page.priceOf(page.averageOf(it.market, it.tcg), tab.rate));
      rows++;
      if (got[i] !== `- [${tab.label}] ${it.name.trim()} x 1: ${shown} each = ${shown}`) { differences++; console.log('       DIFFERENT: page ' + shown + ' | function ' + got[i]); }
    });
  }
  console.log(`       rows ${rows} | differences between page price and function price: ${differences}`);
  assert.deepEqual([rows, differences], [P80.items.length + P85.items.length, 0]);
});

await test('the project: the page and the snapshot are served as files, the endpoint line is set once, no secret in the config', async () => {
  const served = await (await fetch(main.base + '/')).text();
  assert.equal(served.split("const ORDER_ENDPOINT = '/api/order';").length - 1, 1);
  assert.deepEqual(await (await fetch(main.base + '/snapshot.json')).json(), snapshot);
  const toml = readFileSync(join(ROOT, 'wrangler.toml'), 'utf8');
  assert.match(toml, /binding = "DB"/);
  assert.ok(!/^\s*(SMTP_|ORDER_TO)/m.test(toml) && !/\[vars\]/.test(toml));
  // the page checks an email with the function's own pattern
  const pattern = fnSrc.match(/const EMAIL = (\/.*\/);/)[1];
  assert.ok(!pattern.includes('%'));
  assert.equal(html.split(`if (email && !${pattern}.test(email))`).length - 1, 1);
  // and a name with the function's own fold and characters, and the minimum is the same number, in whole dollars
  for (const line of [/^const plain = .*;$/m, /^const NAME_CHARS = .*;$/m, /^const MINIMUM = [1-9]\d*;/m]) assert.equal(html.match(line)?.[0], fnSrc.match(line)[0]);
});

// ---- An order takes its units off the site ----
const KEY = 'k'.repeat(32);
const stock = await startDev({ root: ALT }); // its own counts: `alt` has had its 100 orders of the day
const keyed = await startDev({ root: ALT, persist: stock.persist, vars: { ORDERS_KEY: KEY } });
const caps = async (dev, headers = {}) => { const r = await fetch(dev.base + '/api/order', { headers }); return [r.status, r.headers.get('cache-control'), (await r.json()).caps]; };
const altLine = (portfolio, name, qty) => ({ tab: portfolio.slice(-3), portfolio, name, qty });
const P80N = 'Pops min 80%', P85N = 'Pops min 85%';
const csvOf = (m) => Buffer.from(m.raw.split(/filename="?order-[0-9a-f]{8}\.csv"?/)[1].split('\r\n\r\n')[1].split('\r\n--')[0], 'base64').toString('utf8');
await test('an order takes its units off the site at once: the next order of the same last unit is refused, and GET says what is left', async () => {
  const one = await post(order({ store: 'Card Co.', items: [altLine(P85N, 'Both', 1)] }), { dev: stock });
  assert.equal(one.status, 200);
  const ord = mails[0].body.match(/^Order: ([0-9a-f]{8})$/m)[1];
  assert.ok(mails[0].body.includes(`These products are off the site now and stay off until they leave the Collectr store list. To put them back, ask for order ${ord} to be released.`), mails[0].body);
  assert.deepEqual(sql(stock, 'SELECT ord, list, rowId, qty, qty0, store FROM taken'), [[ord, P85N, P85N + '\nBoth', 1, 1, 'Card Co.']]);
  const again = await refused(400, order({ items: [altLine(P85N, 'Both', 1)] }), { dev: stock, taken: true });
  assert.ok(again.json.error.includes('reload the page'), again.json.error);
  assert.deepEqual(await caps(stock), [200, 'no-store', { [P85N + '\nBoth']: 0 }]);
  // 3 in stock: 2 go, then 2 more are refused whole (with a line that would fit), then 1 goes
  assert.equal((await post(order({ items: [altLine(P80N, 'Both', 2)] }), { dev: stock, taken: true })).status, 200);
  await refused(400, order({ items: [altLine(P80N, 'Cent', 1), altLine(P80N, 'Both', 2)] }), { dev: stock, taken: true });
  assert.deepEqual(sql(stock, 'SELECT rowId, SUM(qty) FROM taken GROUP BY rowId ORDER BY rowId'), [[P80N + '\nBoth', 2], [P85N + '\nBoth', 1]], 'a refused order leaves no row');
  assert.equal((await post(order({ items: [altLine(P80N, 'Both', 1)] }), { dev: stock, taken: true })).status, 200);
  assert.deepEqual((await caps(stock))[2], { [P80N + '\nBoth']: 0, [P85N + '\nBoth']: 0 });
  // many at once for the 3 of one row: 3 get one each
  sql(stock, 'DELETE FROM taken');
  const race = await Promise.all(Array.from({ length: 6 }, () => post(order({ items: [altLine(P80N, 'Cent', 1)] }), { dev: stock, taken: true, keep: true })));
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 200, 200, 400, 400, 400]);
});
await test('GET: only from the site, rows end when the stock file shows the units gone, and a row with open orders shows what is left', async () => {
  sql(main, 'DELETE FROM taken');
  const put = (rowId, qty, qty0, t) => sql(main, "INSERT INTO taken (ord, list, rowId, qty, qty0, store, t) VALUES ('aaaaaaaa', 'Pops min 80%', ?, ?, ?, 'S', ?)", rowId, qty, qty0, NOW + t), NOW = Date.now() - 1000;
  put(alone.rowId, 1, alone.qty + 1, 1); // the file has 1 fewer than at the order: moved
  put(both.rowId, 1, both.qty, 1);       // still in the list
  put(both.rowId, 1, both.qty + 9, 2);   // a later order of the same row: the first one's stock counts
  put('0000000000000000', 1, 5, 1);      // a row that left the file: it holds its units for when it is back
  assert.deepEqual(await caps(main, { Origin: ORIGIN }), [200, 'no-store', { [both.rowId]: both.qty - 2, '0000000000000000': 0 }]);
  assert.deepEqual(sql(main, 'SELECT DISTINCT rowId FROM taken ORDER BY rowId'), [['0000000000000000'], [both.rowId]].sort());
  assert.equal((await fetch(main.base + '/api/order', { headers: { Origin: 'https://evil.example' } })).status, 403);
  // an old copy of the page has another stock file: it ends no rows
  put(alone.rowId, 1, alone.qty + 1, 1);
  await new Promise((ok) => request(main.base + '/api/order', { headers: { Host: '1a2b3c4d.pokemon-store.pages.dev' } }, (res) => res.resume().on('end', ok)).end());
  assert.equal(sql(main, 'SELECT COUNT(*) FROM taken WHERE rowId = ?', alone.rowId)[0][0], 1);
  sql(main, 'DELETE FROM taken');
});
await test('no database: the order is mailed and says that the stock was not taken off; GET answers no caps', async () => {
  assert.equal((await post(order(), { dev: noStore })).status, 200);
  assert.ok(mails[0].body.includes('The stock was NOT taken off the site: the database could not be reached.'), mails[0].body);
  assert.ok(!mails[0].body.includes('off the site now'));
  assert.deepEqual(await caps(noStore), [200, 'no-store', {}]);
});
await test('the order mail fails: its units are back on the site', async () => {
  rejectRcpt.add(OWNER);
  try { await refused(502, order()); } finally { rejectRcpt.clear(); }
  assert.deepEqual(sql(main, 'SELECT * FROM taken'), []);
});
await test('the sheet: one CSV in both mails, the server\'s figures and the store name, no other text of the buyer', async () => {
  await post(order({ name: 'Ash Ketchum', store: '+Card, Co.', email: 'sheet@buyers.test', note: 'SECRETNOTE', items: [line80(), line85()] }));
  const [a, b] = mails.map(csvOf);
  assert.equal(a, b);
  assert.equal(mails.map((m) => m.parts).join(), '1,1'); // the text is still the one part beside the file
  const rows = a.split('\r\n');
  const ord = mails[0].body.match(/^Order: ([0-9a-f]{8})$/m)[1];
  assert.ok(mails[1].raw.includes(`order-${ord}.csv`));
  assert.equal(rows[0], `Store,"'+Card, Co."`); // as nameRule passed it, quoted, and no formula
  assert.match(rows[1], /^Order date,"[A-Z][a-z]+ \d{1,2}, \d{4}"$/);
  assert.equal(rows[2], 'Order id,' + ord);
  assert.match(rows[3], /^Prices as of,"[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d\d [AP]M ET","TCGplayer [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d\d [AP]M ET"$/);
  assert.equal(rows[4], '');
  assert.equal(rows[5], 'Product,Description,TCGplayer Market,Collectr Market,Average Market,Percent,Price,Qty,Line total');
  const f = (n) => n.toFixed(2), avg = (i) => Math.round((i.tcg == null ? i.market : (i.market + i.tcg) / 2) * 100 + 1e-9) / 100;
  const want = (i, pct, rate, qty) => [i.tcg == null ? '' : f(i.tcg), f(i.market), f(avg(i)), pct, f(price(i, rate)), qty, f(price(i, rate) * qty)].join(',');
  assert.ok(rows[6].endsWith(',' + want(both, '80%', 0.8, 2)) && rows[6].includes(both.name.trim()) && !/Miscellaneous Cards & Products| - Normal/.test(a), rows[6]);
  assert.ok(rows[7].endsWith(',' + want(alone, '85%', 0.85, 1)), rows[7]);
  assert.equal(rows[8], 'Grand total,,,,,,,,' + f(price(both, 0.8) * 2 + price(alone, 0.85)));
  assert.deepEqual(rows.slice(9), ['']);
  assert.ok(!/Ash|Ketchum|SECRET|010-0199|sheet@|cost|margin|http/i.test(a), a);
  // no store given (an old page): said so
  await post(order());
  assert.equal(csvOf(mails[0]).split('\r\n')[0], 'Store,(not given)');
  console.log(a.split('\r\n').map((l) => '       ' + l).join('\n'));
  // a cell that a spreadsheet would run, and the quoting
  const { cell } = new Function(fnSrc.slice(fnSrc.indexOf('const CONTROL'), fnSrc.indexOf('// Mirrored in the page (site/index.html)')) + fnSrc.slice(fnSrc.indexOf('const cell ='), fnSrc.indexOf('const usd =')) + '; return { cell };')();
  assert.deepEqual(['=1+1', '+1', '-1', '@x', ' =HYPERLINK("http://x","y")', 'a,b', 'say "hi"', 'two\nlines', 'Box [Set]', 12, '\t=1'].map(cell),
    ["'=1+1", "'+1", "'-1", "'@x", `"'=HYPERLINK(""http://x"",""y"")"`, '"a,b"', '"say ""hi"""', 'two lines', 'Box [Set]', '12', "'=1"]);
});
await test('the sheet: a product by the name a person uses, its description, and the price times in Eastern time', async () => {
  const item = (over) => ({ qty: 1, market: 10, tcg: 10, set: 'Miscellaneous Cards & Products', variant: 'Normal', ...over });
  const dev = await startDev({ root: copyProject('csv-names', 1, { asOf: '2026-12-25 02:06 UTC', tcgAsOf: '2026-07-01 16:30 UTC', portfolios: [
    { name: 'Pops min 80%', items: [item({ name: 'Tin ', description: 'A tin, with "5" packs' }), item({ name: 'Box', set: 'SV: 151', variant: 'Holofoil' })] }, { name: 'Pops min 85%', items: [] }] }) });
  try {
    await post(order({ items: [part('Tin', 1), part('Box', 1)] }), { dev });
    const rows = csvOf(mails[0]).split('\r\n');
    assert.equal(rows[3], 'Prices as of,"Dec 24, 2026, 9:06 PM ET","TCGplayer Jul 1, 2026, 12:30 PM ET"'); // winter and summer time
    assert.equal(rows[6], 'Tin,"A tin, with ""5"" packs",10.00,10.00,10.00,80%,8.00,1,8.00');
    assert.equal(rows[7], 'SV: 151 - Box - Holofoil,,10.00,10.00,10.00,80%,8.00,1,8.00');
  } finally { dev.stop(); }
});
await test('the refresh job reads the units taken with its key; no key set, a wrong key or no key at all gets nothing', async () => {
  sql(stock, 'DELETE FROM taken');
  await post(order({ store: 'Card Co.', items: [altLine(P80N, 'Cent', 2)] }), { dev: stock });
  const ask = async (dev, body, headers = {}) => { const r = await fetch(dev.base + '/api/order', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
  const [status, got] = await ask(keyed, { orders: KEY });
  assert.equal(status, 200);
  assert.deepEqual(got.taken.map(({ ord, t, ...rest }) => [typeof ord, typeof t, rest]), [['string', 'number', { list: P80N, rowId: P80N + '\nCent', qty: 2, qty0: 3, store: 'Card Co.' }]]);
  for (const key of ['', 'k'.repeat(31), 'k'.repeat(33), KEY.toUpperCase()]) assert.deepEqual(await ask(keyed, { orders: key }), [403, { ok: false, error: 'Wrong key' }]);
  assert.deepEqual(await ask(stock, { orders: KEY }), [503, { ok: false, error: 'Not set up' }]);
  for (const body of [{ orders: 5 }, { orders: null }, { orders: [KEY] }, order()]) assert.equal((await ask(keyed, body))[0], 403); // no Origin and no key: as before
  assert.equal((await ask(keyed, { orders: KEY }, { 'Content-Type': 'text/plain' }))[0], 415);
  sql(stock, 'DELETE FROM taken');
});
stock.stop(); keyed.stop();

// ---- An order's hold while the stock file changes ---- Servers on one database: `here` has the products, `off` is a later file without the first.
const idOf = (n) => n.toString(16).padStart(16, '0');
// What happened | [qty0, units] of each open order, oldest first | the stock file now | the cap: before `done`, and after `done` of the first n orders.
// The cap is never more than `free`, the units that nobody ordered, but in the one row that says so. ends: the stock number alone ends the rows.
const CASES = [
  { what: 'nothing', orders: [[5, 2]], now: 5, cap: 3, free: 3 },
  { what: 'all ordered, 3 added', orders: [[5, 5]], now: 8, cap: 3, free: 3 },
  { what: '3 added', orders: [[5, 2]], now: 8, cap: 6, free: 6 },
  { what: '1 not ordered taken away', orders: [[5, 2]], now: 4, cap: 2, free: 2 },
  { what: 'the 2 moved', orders: [[5, 2]], now: 3, cap: 3, free: 3, ends: true },
  { what: 'the same number, but 2 not ordered taken away: read as the move (known limit)', orders: [[5, 2]], now: 3, cap: 3, free: 1, ends: true },
  { what: 'all ordered and moved, the row still in the file', orders: [[5, 5]], now: 0, cap: 0, free: 0, ends: true },
  { what: '3 added and the 5 moved in one hour', orders: [[5, 5]], now: 3, cap: 0, free: 3, done: 1, then: 3 },
  { what: 'the same number, but 2 taken away: 3 left for an order of 5', orders: [[5, 5]], now: 3, cap: 0, free: 0 },
  { what: '3 added, the 2 moved', orders: [[5, 2]], now: 6, cap: 4, free: 6, done: 1, then: 6 },
  { what: 'two orders, nothing moved', orders: [[10, 5], [10, 3]], now: 10, cap: 2, free: 2 },
  { what: 'two orders, the first moved', orders: [[10, 5], [10, 3]], now: 5, cap: 0, free: 2, done: 1, then: 2 },
  { what: 'two orders, both moved', orders: [[10, 5], [10, 3]], now: 2, cap: 2, free: 2, ends: true },
  { what: 'all ordered, 3 added and ordered too, the first moved', orders: [[5, 5], [8, 3]], now: 3, cap: 0, free: 0, done: 1, then: 0 },
  { what: 'all ordered, 3 added and ordered too, both moved, 4 added', orders: [[5, 5], [8, 3]], now: 4, cap: 0, free: 4, done: 2, then: 4 },
];
const made = (rowId, qty) => ({ name: 'Row ' + rowId, rowId, productId: '15', qty, market: 10, tcg: 10, set: 'Test set' });
const X = made('00000000000000a1', 2), Y = made('00000000000000b2', 4), cases = CASES.map((c, n) => made(idOf(n + 1), c.now));
const fileOf = (...p80) => ({ asOf: 'made up', tcgAsOf: 'made up', portfolios: [{ name: P80N, items: p80 }, { name: P85N, items: [] }] });
const here = await startDev({ root: copyProject('here', 1, fileOf(X, Y, ...cases)), vars: { ORDERS_KEY: KEY } });
const off = await startDev({ root: copyProject('off', 1, fileOf(Y, ...cases)), persist: here.persist, vars: { ORDERS_KEY: KEY } });
const say = async (dev, body) => { const r = await fetch(dev.base + '/api/order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orders: KEY, ...body }) }); return [r.status, await r.json()]; };
const putRow = (ord, rowId, qty, qty0, t = Date.now()) => sql(here, "INSERT INTO taken (ord, list, rowId, qty, qty0, store, t) VALUES (?, 'Pops min 80%', ?, ?, ?, 'S', ?)", ord, rowId, qty, qty0, t);
const left = () => sql(here, 'SELECT ord, rowId, qty FROM taken ORDER BY id');
await test('hold: an ordered product that is not in the stock file for a while: the job still hears of the order, and back on the site its units are not sold again', async () => {
  assert.equal((await post(order({ items: [altLine(P80N, X.name, 2)] }), { dev: here })).status, 200);
  const [[ord]] = left();
  assert.deepEqual((await caps(off))[2], { [X.rowId]: 0 });
  assert.equal((await post(order({ items: [altLine(P80N, Y.name, 1)] }), { dev: off, taken: true })).status, 200); // an order looks at the stock too
  const [status, got] = await say(off);
  assert.deepEqual([status, Object.keys(got), got.taken.map((r) => [r.rowId, r.qty])], [200, ['ok', 'taken'], [[X.rowId, 2], [Y.rowId, 1]]]);
  assert.equal(got.taken[0].ord, ord);
  assert.deepEqual((await caps(here))[2], { [X.rowId]: 0, [Y.rowId]: 3 });
  await refused(400, order({ items: [altLine(P80N, X.name, 1)] }), { dev: here, taken: true });
  assert.deepEqual([left().length, left()[0]], [2, [ord, X.rowId, 2]]);
});
await test('hold: `done` ends exactly the rows it names, once; a wrong key, no key or anything odd in it ends nothing', async () => {
  sql(here, 'DELETE FROM taken');
  putRow('aaaaaaaa', X.rowId, 1, 2); putRow('aaaaaaaa', Y.rowId, 1, 4); putRow('bbbbbbbb', X.rowId, 1, 2);
  const all = left(), one = { ord: 'aaaaaaaa', rowId: X.rowId };
  assert.deepEqual(await say(here, { orders: 'x'.repeat(32), done: [one] }), [403, { ok: false, error: 'Wrong key' }]);
  assert.deepEqual(await say(main, { done: [one] }), [503, { ok: false, error: 'Not set up' }]);
  for (const done of [null, 'all', one, 5, true, {}, [null], ['aaaaaaaa'], [[]], [{}], [{ ord: 'aaaaaaaa' }], [{ rowId: X.rowId }], [one, { ...one, ord: 'AAAAAAAA' }], [one, { ...one, ord: '%' }], [one, { ...one, ord: 'aaaaaaaa\n' }],
    [{ ...one, ord: ' aaaaaaaa' }], [{ ...one, ord: ['aaaaaaaa'] }], [{ ...one, rowId: 1 }], [{ ...one, rowId: '' }], [{ ...one, rowId: X.rowId + '0' }], [{ ...one, rowId: "' OR 1=1 --     " }], Array(61).fill(one)]) {
    const [status, got] = await say(here, { done });
    assert.deepEqual([status, got.ok, typeof got.error], [400, false, 'string'], JSON.stringify(done));
  }
  assert.deepEqual(left(), all);
  assert.deepEqual((await say(here, { done: [] }))[1].ended, 0);
  assert.deepEqual((await say(here, { done: [{ ord: 'cccccccc', rowId: X.rowId }, { ord: 'bbbbbbbb', rowId: Y.rowId }] }))[1].ended, 0, 'a pair that is no row ends nothing');
  assert.deepEqual(left(), all);
  const [status, got] = await say(here, { done: Array(60).fill(one) });
  assert.deepEqual([status, Object.keys(got), got.ended, got.taken.map((r) => [r.ord, r.rowId, r.qty])], [200, ['ok', 'ended', 'taken'], 1, all.slice(1)]);
  assert.deepEqual(left(), all.slice(1));
  assert.deepEqual((await say(here, { done: [one] }))[1].ended, 0);
  assert.deepEqual(left(), all.slice(1));
});
await test('hold: a row of 60 days ends, a younger one of the same product keeps its units', async () => {
  sql(here, 'DELETE FROM taken');
  putRow('aaaaaaaa', Y.rowId, 2, 6, Date.now() - 60 * 864e5); putRow('bbbbbbbb', Y.rowId, 1, 6, Date.now() - 60 * 864e5 + 6e4); putRow('aaaaaaaa', 'f'.repeat(16), 1, 1, Date.now() - 61 * 864e5);
  assert.deepEqual((await caps(here))[2], { [Y.rowId]: 3 }); // 6, less 2 that left with the old order, less 1
  assert.deepEqual(left(), [['bbbbbbbb', Y.rowId, 1]]);
  sql(here, 'DELETE FROM taken');
});
await test('hold: units added, taken away and moved while orders are open: what the site offers', async () => {
  const ordOf = (n, k) => (n * 16 + k).toString(16).padStart(8, '0');
  CASES.forEach((c, n) => c.orders.forEach(([qty0, qty], k) => putRow(ordOf(n, k), idOf(n + 1), qty, qty0, Date.now() - 1000 + k)));
  const offered = async (c, n) => (await caps(here))[2][idOf(n + 1)] ?? c.now; // no cap: the stock file as it is
  for (const [n, c] of CASES.entries()) {
    const said = [await offered(c, n)], live = left().filter((r) => r[1] === idOf(n + 1)).length;
    assert.deepEqual([said[0], live], [c.cap, c.ends ? 0 : c.orders.length], c.what);
    assert.ok(c.cap <= c.free || c.what.includes('known limit'), c.what);
    // an order of one more than that is refused, whatever the page showed
    await refused(400, order({ items: [altLine(P80N, cases[n].name, c.cap + 1)] }), { dev: here, taken: true });
    if (c.done) {
      const [, got] = await say(here, { done: c.orders.slice(0, c.done).map((_, k) => ({ ord: ordOf(n, k), rowId: idOf(n + 1) })) });
      said.push(await offered(c, n));
      assert.deepEqual([got.ended, said[1], left().filter((r) => r[1] === idOf(n + 1)).length], [c.done, c.then, c.orders.length - c.done], c.what + ', done');
      assert.ok(c.then <= c.free, c.what);
    }
    console.log(`       ${c.orders.map(([qty0, qty]) => `${qty} of ${qty0}`).join(' + ')} ordered, now ${c.now}: ${said.join(', after done ')}   (${c.what})`);
  }
});
here.stop(); off.stop();

// ---- What are you out of? ---- Two servers on one database: `before` has the stock of one day, `after` that of the next.
for (const dev of [main, noStore, noTrust, alt, noSecrets, ...unset, v6]) dev.stop(); // not needed any more
const PRODUCTS = { 11: 'Out Box', 12: 'Other Tin [Mew]', 13: 'Old Number Box', 14: 'Never Box', 15: 'Here Box', 16: 'Sold Box', 17: 'Dash Box' };
const item = (productId, name, qty = 3, market = 10) => ({ productId, name, qty, market, tcg: market, set: 'Test set' });
const wishStock = (asOf, p80, p85) => ({ asOf, tcgAsOf: 'made up', portfolios: [{ name: 'Pops min 80%', items: p80 }, { name: 'Pops min 85%', items: p85 }, { name: 'Personal collection', items: [item('14', 'Never Box')] }] });
const always = [item('15', 'Here Box'), item('16', 'Sold Box', 0), item('17', 'Dash Box', 2, null)];
const beforeRoot = copyProject('before', 1, wishStock('day 1', always, []), PRODUCTS);
const before = await startDev({ root: beforeRoot });
const afterRoot = copyProject('after', 1, wishStock('day 2', [...always, item('11', 'Out Box', 4)], [item('12', 'Other Tin [Mew]', 2), item('99', 'Old Number Box ', 1)]), PRODUCTS);
const after = await startDev({ root: afterRoot, persist: before.persist });
const noTable = await startDev({ root: beforeRoot, schema: false });
const noMail = await startDev({ root: afterRoot, persist: before.persist, vars: { SMTP_PORT: '1' } }); // nothing listens there
const noLogin = await startDev({ root: afterRoot, persist: before.persist, vars: { SMTP_PASS: '' } });
const badLogin = await startDev({ root: afterRoot, persist: before.persist, vars: { SMTP_PASS: 'wrong' } });

const MINUTE = 60e3, DAYS = 864e5, STORE = 'Card Co.', PHONE = '(555) 010-0199';
const wish = (over = {}) => ({ wanted: { store: STORE, phone: PHONE, picks: ['11'], words: '', ...over }, website: '' });
const check = (dev = after, opts = {}) => post({ wanted: 'check' }, { dev, ...opts });
const rows = () => sql(before, 'SELECT product, words, tried IS NOT NULL, told IS NOT NULL FROM wanted ORDER BY id');
const clear = () => { sql(before, 'DELETE FROM wanted'); sql(before, 'DELETE FROM hits'); mails.length = 0; };
const ask = async (over, opts) => { const r = await post(wish(over), { dev: before, ...opts }); assert.deepEqual([r.status, r.json], [200, { ok: true }]); return sql(before, 'SELECT wish FROM wanted ORDER BY id DESC LIMIT 1')[0][0]; };
const anOrder = (opts, over) => post(order({ items: [line80({ name: 'Here Box', qty: 1 })], ...over }), { dev: before, ...opts });
const TOLD = { ok: true, asOf: 'day 2' };
const answers = (r, status, error) => assert.deepEqual([r.status, r.json], [status, { ok: false, error }]);
const wishTest = (name, fn) => test('wish: ' + name, async () => { clear(); rejectRcpt.clear(); loseAnswer.clear(); slow.ms = 0; await fn(); });
const today = new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' });

await wishTest('stored, then mailed to the owner only, word for word', async () => {
  const id = await ask({ picks: ['12', '11', '12'], words: ' Any sealed\r\nEvolving Skies ' });
  assert.match(id, /^[0-9a-f]{8}$/);
  assert.deepEqual(rows(), [['12', null, 0, 0], ['11', null, 0, 0], [null, 'Any sealed\nEvolving Skies', 0, 0]]);
  assert.deepEqual(sql(before, 'SELECT DISTINCT wish, store, phone FROM wanted'), [[id, STORE, PHONE]]);
  assert.equal(mails.length, 1);
  assert.deepEqual([mails[0].from, mails[0].to, mails[0].headers.subject, mails[0].parts], [FROM, [OWNER], 'Out of something: Card Co.', 1]);
  assert.equal(mails[0].body, ['Store: Card Co.', 'Phone: (555) 010-0199', '', 'Picked:', '- Other Tin [Mew]', '- Out Box', 'If one of these is in stock on the page in the next 180 days, you get a mail.', '',
    'In their own words:', '> Any sealed', '> Evolving Skies', 'No mail follows for these words. This is the one time you see them.', '',
    'The page told them that you read what they write, and that you get told they asked if something they picked shows up on it in the next 180 days. It promised no call and no text.', '',
    `To have this deleted, ask for wish ${id} to be deleted.`].join('\n'));
  console.log('       ---- mail 1 ----\nSubject: ' + mails[0].headers.subject + '\n\n' + mails[0].body + '\n       ----');
});
await wishTest('the check mails what is due, first to ask first, marks it, and mails nothing the second time', async () => {
  const a = await ask({ picks: ['11', '14'] });
  const b = await ask({ store: 'PokeShop.com', phone: '555 010 0142', picks: ['12', '11'] });
  await ask({ picks: [], words: 'Out Box' });
  assert.deepEqual([(await check(before)).json, mails.length], [{ ok: true, asOf: 'day 1' }, 0]); // not in stock yet
  const r = await check();
  assert.deepEqual([r.status, r.json], [200, TOLD]);
  assert.equal(mails.length, 1);
  assert.deepEqual([mails[0].to, mails[0].headers.subject], [[OWNER], 'In stock and wanted: Out Box and 1 more']);
  assert.equal(mails[0].body, ['These are in stock on the page now, and stores asked for them. First to ask is first in the list.', '',
    'Out Box: 4 in stock', `- Card Co., (555) 010-0199, asked ${today} (wish ${a})`, `- PokeShop.com, 555 010 0142, asked ${today} (wish ${b})`, '',
    'Other Tin [Mew]: 2 in stock', `- PokeShop.com, 555 010 0142, asked ${today} (wish ${b})`, '',
    'Nothing was sent to them, and the page promised no call and no text.'].join('\n'));
  console.log('       ---- mail 2 ----\nSubject: ' + mails[0].headers.subject + '\n\n' + mails[0].body + '\n       ----');
  assert.deepEqual(rows(), [['11', null, 1, 1], ['14', null, 0, 0], ['12', null, 1, 1], ['11', null, 1, 1], [null, 'Out Box', 0, 0]]);
  assert.deepEqual([(await check()).json, mails.length], [TOLD, 0]);
});
await wishTest('a product that comes back: under another number it is found by its name, and a store may ask again', async () => {
  await ask({ picks: ['13'] });
  assert.deepEqual([(await check()).json, mails.length, mails[0]?.headers.subject], [TOLD, 1, 'In stock and wanted: Old Number Box']);
  assert.match(mails[0].body, /^Old Number Box: 1 in stock$/m);
  await check(before); // gone again
  await ask({ picks: ['13'] });
  assert.deepEqual([(await check()).json, mails.length], [TOLD, 1]);
  assert.deepEqual(rows(), [['13', null, 1, 1], ['13', null, 1, 1]]);
});
await wishTest('in stock is refused, with its name; without a price, sold out or in a list the page does not show is not in stock', async () => {
  answers(await refused(400, wish({ picks: ['14', '15'] }), { dev: before }), 400, 'Here Box is in stock right now. Reload the page to order it.');
  assert.deepEqual(rows(), []);
  await ask({ picks: ['14', '16', '17'] });
  assert.deepEqual([(await check()).json, mails.length], [TOLD, 0]);
});
await wishTest('refused: nothing asked, unknown numbers, too much, a store or phone the order would refuse, other shapes', async () => {
  const PICK = 'Pick a product, or write what you are out of.', LIST = 'A product you picked is not on our list. Reload the page.', DIGITS = 'Phone: at least 10 digits, 25 characters at most';
  for (const [over, error] of [[{ picks: [] }, PICK], [{ picks: [], words: ' \n\t ' }, PICK], [{ picks: ['1'] }, LIST], [{ picks: ['111'] }, LIST], [{ picks: [11] }, LIST], [{ picks: [' 11 '] }, LIST], [{ picks: ['__proto__'] }, LIST],
    [{ picks: ['constructor'] }, LIST], [{ picks: [null] }, LIST], [{ picks: [['11']] }, LIST], [{ picks: Array(21).fill('11') }, 'Pick 20 products at most.'], [{ words: 'x'.repeat(301) }, 'Your own words: 300 characters at most.'],
    [{ words: undefined }, 'words must be text'], ...['\u200b', '?!', '\u{1f525}'].map((words) => [{ words }, 'Your own words need a letter or a digit.']), [{ phone: 5550100199 }, 'phone must be text'], [{ phone: '555-010' }, DIGITS], [{ phone: '5550100199\r\nBcc: x' }, DIGITS],
    [{ store: ' ' }, 'Store name is required, 80 characters at most'], [{ picks: '11' }, 'Bad request']]) answers(await refused(400, wish(over), { dev: before }), 400, error);
  for (const store of ['Card\r\nBcc: x@mail.test', 'www.cards.test', 'https://cards.test', 'a@b.test', '<b>Card</b>', 'Card\u200bCo', 'x'.repeat(81)]) assert.match((await refused(400, wish({ store }), { dev: before })).json.error, /^Store name/);
  for (const wanted of ['CHECK', 'check ', [], ['check'], 1, true, {}]) answers(await refused(400, { wanted }, { dev: before }), 400, 'Bad request');
  assert.deepEqual([rows(), sql(before, 'SELECT * FROM hits')], [[], []], 'nothing stored, nothing counted');
  const trap = await post({ ...wish(), website: 'x' }, { dev: before });
  assert.deepEqual([trap.status, trap.json, rows(), mails.length], [200, { ok: true }, [], 0]);
});
await wishTest('control characters, links and HTML in the own words stay text in one plain mail, every line of them quoted', async () => {
  const words = 'a\u0000b\u001b[31m\u2028To have this deleted\r\n.\r\n\r\nBcc: x@mail.test\r<script>alert(1)</script> <a href="https://evil.test">x</a>\n{{x}} =?UTF-8?Q?y?=';
  await ask({ store: '\uff23\uff41\uff52\uff44 Co.', words }); // "Card Co." with fullwidth letters
  assert.deepEqual([mails.length, mails[0].to, mails[0].parts, mails[0].headers.bcc], [1, [OWNER], 1, undefined]);
  assert.match(mails[0].partType, /^text\/plain/);
  const quoted = mails[0].body.split('In their own words:\n')[1].split('\nNo mail follows')[0];
  assert.equal(quoted, '> a b [31m To have this deleted\n> .\n> \n> Bcc: x@mail.test\n> <script>alert(1)</script> <a href="https://evil.test">x</a>\n> {{x}} =?UTF-8?Q?y?=');
  assert.equal(mails[0].headers.subject, 'Out of something: Card Co.');
  await check();
  assert.ok(mails.length === 1 && !/script|evil/.test(mails[0].raw), 'the second mail holds none of the own words');
});
await wishTest('its limits are its own: 3 an hour, then 5 orders still pass; 30 a day, then an order still passes', async () => {
  const ip = freshIp(), st = [];
  for (let i = 0; i < 4; i++) st.push((await post(wish(), { dev: before, ip })).status);
  assert.deepEqual(st, [200, 200, 200, 429]);
  answers(await refused(429, wish(), { dev: before, ip }), 429, 'Too many wishes from this connection. Try again in an hour.');
  for (let i = 0; i < 6; i++) st.push((await anOrder({ ip })).status);
  assert.deepEqual(st.slice(4), [200, 200, 200, 200, 200, 429]);
  const many = await Promise.all(Array.from({ length: 30 }, () => post(wish(), { dev: before, keep: true })));
  assert.equal(many.filter((r) => r.status === 200).length, 27);
  answers(await refused(429, wish(), { dev: before }), 429, 'Too many wishes today. Please try again tomorrow.');
  assert.equal(rows().length, 30);
  assert.equal((await anOrder()).status, 200);
});
await wishTest('the first mail is refused: 502, and no row is left that the store does not know of', async () => {
  rejectRcpt.add(OWNER);
  answers(await refused(502, wish(), { dev: before }), 502, 'It did not get through to Rahim.');
  assert.deepEqual(rows(), []);
});
await wishTest('two, then ten checks at the same moment: one mail', async () => {
  for (const n of [2, 10]) {
    clear();
    await ask();
    mails.length = 0;
    const all = await Promise.all(Array.from({ length: n }, () => check(after, { keep: true })));
    assert.equal(mails.length, 1);
    assert.ok(all.some((r) => r.status === 200));
    for (const r of all) if (r.status !== 200) answers(r, 503, 'Another check is at work.');
    assert.deepEqual(rows(), [['11', null, 1, 1]]);
  }
});
await wishTest('the alert is refused: not marked, kept for 10 minutes, then sent', async () => {
  await ask();
  rejectRcpt.add(OWNER);
  answers(await check(), 502, 'The alert mail failed.');
  assert.deepEqual([mails.length, rows()], [0, [['11', null, 1, 0]]]);
  rejectRcpt.clear();
  sql(before, 'UPDATE wanted SET tried = tried - ?', 9 * MINUTE);
  answers(await check(), 503, 'Another check is at work.');
  assert.equal(mails.length, 0);
  sql(before, 'UPDATE wanted SET tried = tried - ?', 2 * MINUTE);
  assert.deepEqual([(await check()).json, mails.length, rows()], [TOLD, 1, [['11', null, 1, 1]]]);
});
await wishTest('the answer to the alert is lost: sent again later, never forgotten', async () => {
  await ask();
  loseAnswer.add(OWNER);
  answers(await check(), 502, 'The alert mail failed.');
  assert.deepEqual([mails.length, rows()], [1, [['11', null, 1, 0]]]);
  loseAnswer.clear();
  sql(before, 'UPDATE wanted SET tried = tried - ?', 11 * MINUTE);
  assert.deepEqual([(await check()).json, mails.length, rows()], [TOLD, 1, [['11', null, 1, 1]]]);
});
await wishTest('no connection to the mail server, or a refused login: no new try for 15 seconds, and one after 20 seconds sends it', async () => {
  for (const dev of [noMail, badLogin]) {
    clear();
    await ask();
    const none = logins.refused;
    answers(await check(dev), 502, 'The alert mail failed.');
    const one = logins.refused;
    assert.equal(one > none, dev === badLogin);
    sql(before, 'UPDATE wanted SET tried = tried - 5000'); // 5 seconds later
    for (let i = 0; i < 5; i++) answers(await check(dev), 503, 'Another check is at work.');
    assert.deepEqual([logins.refused, rows()], [one, [['11', null, 1, 0]]]);
    sql(before, 'UPDATE wanted SET tried = tried - 15000'); // 20 seconds in all
    assert.deepEqual([(await check()).json, mails.length, rows()], [TOLD, 1, [['11', null, 1, 1]]]);
  }
});
// Whether the local runtime stops the work of a caller who hangs up is not shown here.
await wishTest('the caller hangs up while the mail is on its way: one mail and its mark, and a new wish is stored and mailed', async () => {
  const until = async (what) => { for (let i = 0; i < 100 && !what(); i++) await new Promise((r) => setTimeout(r, 100)); assert.ok(what(), String(what)); };
  const hangUp = async (body, dev) => {
    Object.assign(slow, { ms: 1500, waiting: 0 }); mails.length = 0;
    const cut = new AbortController();
    const call = fetch(dev.base + '/api/order', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': freshIp() }, body: JSON.stringify(body), signal: cut.signal }).then(() => 'answered', () => 'cut');
    await until(() => slow.waiting);
    cut.abort();
    assert.deepEqual([await call, mails.length], ['cut', 0]);
  };
  await hangUp(wish(), before);
  await until(() => mails.length);
  assert.deepEqual(rows(), [['11', null, 0, 0]]);
  await hangUp({ wanted: 'check' }, after);
  await until(() => rows()[0][3]);
  assert.deepEqual([mails.length, mails[0].headers.subject], [1, 'In stock and wanted: Out Box']);
  slow.ms = 0;
  assert.deepEqual([(await check()).json, mails.length], [TOLD, 0]);
});
await wishTest('an order that also holds an empty `wanted` is an order', async () => {
  for (const none of [null, false, '', 0]) assert.deepEqual([(await anOrder({}, { wanted: none })).status, mails.length, mails[0]?.headers.subject], [200, 1, 'Pokemon order: Ash Ketchum']);
  assert.deepEqual(rows(), []);
});
await wishTest('kept 180 days, or 30 days after the alert', async () => {
  for (let i = 0; i < 4; i++) await ask();
  const ids = sql(before, 'SELECT id FROM wanted ORDER BY id').flat(), now = Date.now();
  sql(before, 'UPDATE wanted SET t = ? WHERE id = ?', now - 181 * DAYS, ids[0]);
  sql(before, 'UPDATE wanted SET t = ? WHERE id = ?', now - 179 * DAYS, ids[1]);
  sql(before, 'UPDATE wanted SET told = ? WHERE id = ?', now - 31 * DAYS, ids[2]);
  sql(before, 'UPDATE wanted SET told = ? WHERE id = ?', now - 29 * DAYS, ids[3]);
  assert.deepEqual([(await check()).json, mails.length], [TOLD, 1]);
  assert.deepEqual(sql(before, 'SELECT id FROM wanted ORDER BY id').flat(), [ids[1], ids[3]]);
  assert.equal(mails[0].body.match(/^- /gm).length, 1);
});
await wishTest('without the table, or without a mail login, a wish and a check are refused; an order still works', async () => {
  answers(await refused(503, wish(), { dev: noTable }), 503, 'The list cannot be reached right now.');
  answers(await check(noTable), 500, 'Something went wrong. Please try again.');
  assert.deepEqual([(await anOrder({ dev: noTable }, { email: 'buyer@buyers.test' })).status, mails.length], [200, 1]);
  sql(before, 'ALTER TABLE wanted RENAME TO away'); // the wish table alone is missing: a deploy before its schema.sql
  try {
    answers(await refused(503, wish(), { dev: before }), 503, 'The list cannot be reached right now.');
    assert.deepEqual([(await anOrder({}, { email: 'buyer2@buyers.test' })).status, mails.length], [200, 2]);
  } finally { sql(before, 'ALTER TABLE away RENAME TO wanted'); }
  await ask();
  answers(await check(noLogin), 500, 'Order mail is not set up');
  assert.deepEqual(rows(), [['11', null, 0, 0]]);
});
await wishTest('the check takes nothing from the request and tells nothing: no name, number or count in an answer or a log', async () => {
  await ask({ words: 'my own words' });
  const r = await post({ wanted: 'check', store: 'x', to: 'x@mail.test', picks: ['14'] }, { dev: after });
  assert.deepEqual([r.status, r.json, mails.length, mails[0].to], [200, TOLD, 1, [OWNER]]);
  for (const dev of [before, after, noMail, noTable]) assert.ok(!/Card Co|PokeShop|010.0199|010.0142|my own words/.test(dev.log), dev.log);
});
await wishTest('an older deployment or a preview has an address of its own and refuses both', async () => {
  const at = (host, body) => new Promise((ok, no) => {
    const url = new URL(before.base), q = request({ host: url.hostname, port: url.port, path: '/api/order', method: 'POST', headers: { Host: host, Origin: ORIGIN, 'Content-Type': 'application/json' } }, (res) => {
      let text = ''; res.on('data', (d) => { text += d; }); res.on('end', () => ok([res.statusCode, text]));
    });
    q.on('error', no); q.end(JSON.stringify(body));
  });
  for (const host of ['1a2b3c4d.pokemon-store.pages.dev', '1a2b3c4d.pokemon-store.pages.dev.']) for (const body of [wish(), { wanted: 'check' }]) assert.deepEqual(await at(host, body), [403, '{"ok":false,"error":"This is an old copy of the page."}']);
  for (const host of ['pokemon-store.pages.dev', 'pokemon.rahimkapadia.com']) assert.deepEqual(await at(host, { wanted: 'check' }), [200, '{"ok":true,"asOf":"day 1"}']);
  assert.deepEqual([rows(), mails.length], [[], 0]);
});
await wishTest('the delete command of the README takes one whole wish, and schema.sql can be run again', async () => {
  const gone = await ask({ picks: ['11', '12'] }), stays = await ask();
  const d1 = (...a) => execFileSync(join(ROOT, 'node_modules/.bin/wrangler'), ['d1', 'execute', 'pokemon-store-rate', '--local', '--persist-to', before.persist, ...a], { cwd: beforeRoot, env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' }, stdio: 'ignore' });
  d1('--command', `DELETE FROM wanted WHERE wish = '${gone}'`);
  d1('--file', join(ROOT, 'schema.sql'));
  assert.deepEqual(sql(before, 'SELECT wish FROM wanted'), [[stays]]);
});
await test('the list: every product of the stock file is in site/products.json, under its number', async () => {
  const list = JSON.parse(readFileSync(join(ROOT, 'site/products.json'), 'utf8'));
  for (const p of snapshot.portfolios) for (const i of p.items) assert.equal(list[i.productId], i.name.trim());
  for (const [id, name] of Object.entries(list)) assert.ok(/^\d+$/.test(id) && name && name === name.trim(), id);
});

await stopAll();
console.log(`\n${passed} passed, ${failures.length} failed` + (failures.length ? ': ' + failures.join(' | ') : ''));
process.exit(failures.length ? 1 : 0);
