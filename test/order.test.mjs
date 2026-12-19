// node test/order.test.mjs : the real Pages Function under `wrangler pages dev` (local D1), a local TLS SMTP catcher
// and the real snapshot. Nothing leaves 127.0.0.1. Every address used here is under .test (reserved, never deliverable).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FROM, MINIMUM, MINIMUMS, OWNER, ROOT, copyProject, limitStock, mails, rejectRcpt, smallStock, startDev, stopAll } from './helpers.mjs';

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
async function post(body, { dev = main, ip = freshIp(), method = 'POST', headers = {}, raw, keep = false } = {}) {
  if (!keep) mails.length = 0;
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
  // plain text only: one text/plain part, no HTML, nothing attached
  for (const m of mails) {
    assert.equal(m.parts, 1);
    assert.match(m.partType, /^text\/plain/);
    assert.ok(!/text\/html|Content-Disposition/i.test(m.raw));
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
  for (const method of ['GET', 'PUT', 'DELETE', 'HEAD']) {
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
  const statuses = (await Promise.all(Array.from({ length: 20 }, () => post(order(), { ip, keep: true })))).map((r) => r.status);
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
  const answers = await Promise.all(Array.from({ length: 105 }, (x, i) => post(order({ items: [l] }), { dev: alt, ip: '198.51.100.' + i, keep: true })));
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

await stopAll();
console.log(`\n${passed} passed, ${failures.length} failed` + (failures.length ? ': ' + failures.join(' | ') : ''));
process.exit(failures.length ? 1 : 0);
