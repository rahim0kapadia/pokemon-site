// node test/e2e.mjs : the page and the function together under `wrangler pages dev`, in a headless browser at 390 px.
// Everything stays on 127.0.0.1: the browser's requests to any other host (product images) are aborted and
// mail goes to the local TLS catcher. Playwright is not a dependency of this project: it is loaded from this
// project if installed, else from PLAYWRIGHT_FROM (default /home/dev/qa/).
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { FROM, MINIMUM, MINIMUMS, OWNER, ROOT, UNPRICED, copyProject, limitStock, mails, smallStock, sql, startDev, stopAll } from './helpers.mjs';

let chromium;
for (const from of [join(ROOT, 'package.json'), process.env.PLAYWRIGHT_FROM || '/home/dev/qa/']) {
  try { ({ chromium } = createRequire(from)('playwright')); break; } catch {}
}
if (!chromium) { console.error('e2e: Playwright not found. Set PLAYWRIGHT_FROM to a folder that has it installed.'); process.exit(1); }
const SHOTS = process.env.E2E_SHOTS || join(ROOT, 'test', '.tmp'); // stopAll() removes test/.tmp; set E2E_SHOTS to keep the screenshots
mkdirSync(SHOTS, { recursive: true });

// Runs 1 to 12 use a copy of the project with this fixed snapshot (as order.test.mjs does), so the page and the function have
// the same data every day, whatever the daily job wrote. The 80% list: 24 products, the first with 1 left, then one sold out, and two with no price, which are not in the store. Run 13 renders the real file.
const product = (name, qty, market, tcg) => ({ name, qty, market, tcg, set: 'Test set', variant: 'Normal' });
const FIXED = { asOf: '2026-12-18 12:00 UTC', tcgAsOf: '2026-12-18 12:05 UTC', portfolios: [
  { name: 'Pops min 80%', items: [product('Test Box 1 ', 1, 169.75, 170.24), product('Test Box sold out', 0, 49.99, 50.01),
    ...Array.from({ length: 23 }, (_, k) => product(`Test Box ${k + 2}`, 2 + (k % 3), (1005 + 731 * k) / 100, (1011 + 729 * k) / 100)), ...UNPRICED] },
  { name: 'Pops min 85%', items: [product('Test Tin 1', 1, 807.69, 807.01), product('Test Tin 2', 3, 24.15, null)] }] };
const dev = await startDev({ root: copyProject('e2e', 1, FIXED) }); // a minimum of $1: the minimum has its own run, with the real amount
const browser = await chromium.launch();
const aborted = new Set();
const posts = [];
// broken: the page arrives with a script that does not parse. before: runs on the context ahead of the page.
// wait: what shows that the page is ready. taken: keep the units that earlier orders took off the page; without it they are put back, because the
// runs pick their rows by the stock file. The rest goes to newContext.
async function open({ broken = false, base = dev.base, before, wait = broken ? null : '.row', taken = false, ...options } = {}) {
  if (!taken && base === dev.base) sql(dev, 'DELETE FROM taken');
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, ...options });
  await context.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.hostname === '127.0.0.1') return route.continue();
    aborted.add(u.hostname);
    return route.abort();
  });
  if (broken) await context.route(dev.base + '/', async (route) => {
    const response = await route.fetch();
    return route.fulfill({ response, body: (await response.text()).replace('<script>', '<script>@ ') });
  });
  await before?.(context);
  const page = await context.newPage();
  if (!broken) page.on('pageerror', (e) => { throw e; });
  page.on('response', async (r) => { if (new URL(r.url()).pathname === '/api/order' && r.request().method() !== 'GET') posts.push({ method: r.request().method(), status: r.status(), answer: await r.text() }); });
  await page.goto(base + '/', { waitUntil: 'load' });
  if (wait) await page.locator(wait).first().waitFor();
  return page;
}
// Picks `qty` of row `n` on the open tab and returns what the page shows for it.
async function pick(page, n, qty) {
  const row = page.locator('.row').nth(n);
  for (let i = 0; i < qty; i++) await row.getByRole('button', { name: /^One more/ }).click();
  const tab = (await page.locator('.tab[aria-selected=true]').innerText()).match(/\d+%/)[0];
  return { tab, name: await row.locator('.name').innerText(), qty: Number(await row.locator('input').inputValue()), each: (await row.locator('.price').innerText()).match(/\$[\d,]+\.\d\d/)[0] };
}
const fill = async (page, f) => { for (const [k, v] of Object.entries(f)) await page.locator(`#form [name=${k}]`).fill(v); };
const cents = (usd) => Math.round(Number(usd.replace(/[$,]/g, '')) * 100);
const usd = (c) => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// A run that needs stock picks its row by the stock in the snapshot the page is served, never by the row's position.
const inStock = (p) => p.items.filter((i) => i.qty > 0 && i.market > 0); // what the page lists: in stock and with a price
const FIRST = inStock(FIXED.portfolios.find((p) => p.name === 'Pops min 80%') || { items: [] }); // the rows of the first tab, in order
const barText = (page) => page.locator('#bar-text').innerText().then((t) => t.split('\n'));
// The first row on the first tab, other than `skip`, with `need` or more in stock. With none, `run` stops here and says so.
function rowWith(need, run, skip = -1) {
  const n = FIRST.findIndex((i, k) => k !== skip && i.qty >= need);
  assert.ok(n >= 0, `${run} needs a product with ${need} or more in stock on the 80% tab; the most any product there has is ${Math.max(0, ...FIRST.filter((i, k) => k !== skip).map((i) => i.qty))}`);
  return n;
}

// ---- the name, the sign and the two lines about the name ----
const NAME = 'Last Resort';
const HEADLINE = NAME + ': sealed Pokemon for Tampa Bay card stores';
const effect = (percent) => `Your store used ${NAME.toUpperCase()}! It's ${percent} effective. Every price here is ${percent} of the average market price.`;
const RATES = '80% for the usual. 85% for the hard to get.';
const effectLine = async (page) => (await page.locator('#effect').innerText()).replace(/\s+/g, ' ').trim();

// ---- run 1: a full order ----
const NOTE = 'Text me first please. E2ENOTE';
let page = await open();
console.log(`page: ${dev.base}/ at 390 x 844, title "${await page.title()}", rows on the first tab ${await page.locator('.row').count()}`);
const tabsWithRows = [await page.getByRole('tab').count(), await page.locator('.row').count()];
assert.ok(tabsWithRows[0] >= 2 && tabsWithRows[1] >= 21, `runs 1, 6 and 7 need both lists in stock and run 6 needs 21 products on the first tab; found ${tabsWithRows[0]} tabs and ${tabsWithRows[1]} products`);
assert.deepEqual([await page.title(), await page.locator('meta[property="og:title"]').getAttribute('content'), await page.getByRole('heading', { level: 1 }).innerText()], [HEADLINE, HEADLINE, NAME]);
const sign = await page.locator('.sign text').evaluateAll((all) => all.map((t) => t.textContent));
assert.deepEqual(sign, ['SEALED POKEMON', NAME, NAME, 'YOU WANTED 50%.', 'WE KNOW.', 'NO', 'VACANCY']); // the name twice: its shadow and itself
assert.ok((await page.locator('footer').innerText()).startsWith(NAME + '. '));
assert.equal(await page.locator('header .only').innerText(), "Only works after you've tried everyone else.");
// The percentage in the line at the lists is the rate of the open one.
for (const [n, percent] of [[1, '85%'], [0, '80%']]) {
  await page.getByRole('tab').nth(n).click();
  assert.equal(await effectLine(page), effect(percent));
  assert.equal(await page.locator('#rates').innerText(), RATES); // both lists: said on either tab
}
// The trade-in answer sits right after the 30 days entry, with the payment ones.
assert.equal((await page.locator('#pool-h + dl > div:has-text("I want 30 days to pay.")').evaluate((e) => e.nextElementSibling.innerText)).replace(/\s+/g, ' ').trim(), "Can I pay with a trade-in? We'd offer you store credit, but you'd recognize the move. Cash or Zelle.");
// A complaint answered in advance: the California number, just before the entry with the phone number.
assert.equal((await page.locator('#pool-h + dl > div:has-text("Let me talk to someone else.")').evaluate((e) => e.previousElementSibling.innerText)).replace(/\s+/g, ' ').trim(), 'Why is that a California number? The area code says California. The driver says St. Pete.');
const source = readFileSync(join(ROOT, 'site', 'index.html'), 'utf8');
for (const gone of [/inventory\s+of/i, /except the price/i]) assert.ok(!gone.test(source), 'the page still says ' + gone);
assert.deepEqual(await page.evaluate(() => document.fonts.ready.then((f) => [...f].map((x) => x.family.replace(/"/g, '') + ' ' + x.status).sort())), ['Jost loaded', 'League Gothic loaded', 'Yellowtail loaded']);
const two = rowWith(2, 'run 1');
const picks = [await pick(page, two, 2), await pick(page, rowWith(1, 'run 1', two), 1)];
await page.getByRole('tab').nth(1).click();
picks.push(await pick(page, 0, 1), await pick(page, 1, 1));
// The second one has a Collectr price only: a dash for TCGplayer, and a price all the same.
assert.deepEqual([await page.locator('.row').nth(1).locator('.mkt dd').allInnerTexts(), picks.at(-1).each], [['$24.15', '—', '$24.15'], '$20.53']);
const sumOfPicks = usd(picks.reduce((s, p) => s + cents(p.each) * p.qty, 0));
assert.deepEqual([await barText(page), await page.locator('#total b').innerText()], [['5 items', sumOfPicks], sumOfPicks]);
await fill(page, { name: 'Mary', store: 'J&J Cards', phone: '(555) 010-0142', email: 'mary@buyers.test', note: NOTE });
const sendingBoth = page.waitForRequest('**/api/order');
await page.locator('#go').click();
await page.locator('#thanks').waitFor({ state: 'visible' });
const thanks = await page.locator('#thanks').innerText();
await page.screenshot({ path: join(SHOTS, 'e2e-thanks.png'), fullPage: true });
assert.ok(thanks.includes('Order sent') && thanks.includes('Thank you, Mary, for the order for J&J Cards.') && thanks.includes('A confirmation is on its way to mary@buyers.test.'), thanks);
const posted = (await sendingBoth).postDataJSON();
assert.deepEqual([posted.name, posted.store], ['Mary', 'J&J Cards']);
assert.equal(await page.locator('#thanks-name b, #thanks-name *').count(), 0); // text, never HTML
assert.deepEqual(posts, [{ method: 'POST', status: 200, answer: '{"ok":true}' }]);
assert.equal(mails.length, 2);
const [toOwner, toBuyer] = mails;
assert.deepEqual([toOwner.from, toOwner.to, toBuyer.from, toBuyer.to], [FROM, [OWNER], FROM, ['mary@buyers.test']]);
assert.deepEqual([toOwner.headers.subject, toOwner.headers['reply-to'], toBuyer.headers['reply-to']], ['Pokemon order: J&J Cards (Mary)', 'mary@buyers.test', FROM]);
assert.ok(toOwner.body.includes('\nName: Mary\nStore: J&J Cards\n'), toOwner.body);
assert.ok(!/Mary|J&J/.test(toBuyer.raw), 'the buyer mail holds neither name');
console.log('picked on the page (name, tab, quantity, price shown on the page):');
for (const p of picks) {
  const line = `- [${p.tab}] ${p.name} x ${p.qty}: ${p.each} each = ${usd(cents(p.each) * p.qty)}`;
  console.log('  ' + line);
  assert.ok(toOwner.body.includes(line) && toBuyer.body.includes(line), 'both mails must hold the page price: ' + line);
}
const total = 'Total: ' + sumOfPicks;
assert.ok(toOwner.body.includes(total) && toBuyer.body.includes(total), total);
assert.ok(toOwner.body.includes('Note: ' + NOTE) && !toBuyer.raw.includes('E2ENOTE'));
assert.ok(toBuyer.body.includes('Delivery and payment are in person.') && toBuyer.body.includes('Rahim will call you from (650) 484-6374 to confirm before delivery.'));
console.log(`prices: the ${picks.length} lines and "${total}" in both mails equal the prices shown on the page`);
console.log('thank-you screen: ' + thanks.split('\n').filter(Boolean).slice(0, 3).join(' | '));
for (const m of mails) {
  const heads = ['from', 'to', 'reply-to', 'subject', 'auto-submitted'].filter((h) => m.headers[h]).map((h) => `${h}: ${m.headers[h]}`).join('\n');
  console.log(`\n===== mail: envelope from ${m.from} to ${m.to.join(', ')} =====\n${heads}\npart: ${m.partType} (parts: ${m.parts})\n\n${m.body}`);
}

// ---- the units of that order are off the page for the next store, before any refresh of the stock file ----
{
  const next = await open({ taken: true }), left = FIRST[two].qty - 2, row = next.locator('.row').filter({ has: next.locator('.name').getByText(picks[0].name, { exact: true }) });
  assert.deepEqual(left ? await row.locator('.stock').allInnerTexts() : await row.count(), left ? [left + ' in stock'] : 0);
  console.log(`\nafter the order of 2 x ${picks[0].name}: the page shows ${left} in stock (the stock file says ${FIRST[two].qty})`);
  await next.context().close();
}

// ---- run 2: a name the page lets through and the function refuses: the page shows the function's words ----
mails.length = 0; posts.length = 0;
page = await open();
await pick(page, 0, 1);
await fill(page, { name: '(&)', store: 'J&J Cards', phone: '555 010 0142' });
await page.locator('#go').click();
await page.locator('#err').waitFor({ state: 'visible' });
const shown = await page.locator('#err').innerText();
await page.screenshot({ path: join(SHOTS, 'e2e-error.png'), fullPage: true });
assert.equal(posts.length, 1);
assert.equal(posts[0].status, 400);
assert.equal(shown, 'Your order was not sent. ' + JSON.parse(posts[0].answer).error);
assert.equal(mails.length, 0);
assert.equal(await page.locator('#thanks').isVisible(), false);
assert.equal(await page.locator('#go').innerText(), 'Send order');
console.log(`\nbad name "(&)": function answered ${posts[0].status} ${posts[0].answer}\n  page error line: ${shown}\n  mails: ${mails.length}`);

// ---- run 3: a name with a link: the page's own rule stops it before anything is sent ----
posts.length = 0;
await fill(page, { name: 'visit evil.com' });
await page.locator('#go').click();
const local = await page.locator('#err').innerText();
assert.match(local, /^Your name: /);
await fill(page, { name: 'Mary', store: 'visit www.evil.com' });
await page.locator('#go').click();
assert.match(await page.locator('#err').innerText(), /^Store name: Please write it without https:\/\/ or www\./);
assert.equal(posts.length, 0);
assert.equal(mails.length, 0);
console.log(`bad name "visit evil.com": requests sent ${posts.length}, page error line: ${local}`);

// ---- run 4: a quantity changed while the order is being sent: the sent screen shows what was posted, not the new pick ----
mails.length = 0; posts.length = 0;
page = await open();
const n = rowWith(2, 'run 4');
await pick(page, n, 1);
await fill(page, { name: 'Mary', store: 'J&J Cards', phone: '555 010 0142' });
let release;
const held = new Promise((ok) => { release = ok; });
await page.route('**/api/order', async (route) => { await held; await route.continue(); });
const request = page.waitForRequest('**/api/order');
await page.locator('#go').click();
const { items } = (await request).postDataJSON();
const changed = await pick(page, n, 1);
assert.deepEqual([items.length, items[0].qty, changed.qty, await page.locator('#thanks').isVisible()], [1, 1, 2, false]);
release();
await page.locator('#thanks').waitFor({ state: 'visible' });
const paid = usd(Math.round(items[0].priceEach * 100) * items[0].qty);
assert.deepEqual(await page.locator('#thanks-cart li').allInnerTexts(), [`${changed.name}\n${items[0].qty} at ${changed.each} each, 80% of market\n${paid}`]);
const sentTotal = (await page.locator('#thanks-total').innerText()).replace(/\s+/g, ' ');
assert.equal(sentTotal, 'Total if you keep everything ' + paid);
assert.equal(await page.locator('#bar').isVisible(), false);
assert.equal(mails.length, 1); // no buyer email given: the owner's mail only
assert.ok(mails[0].body.includes(`${changed.name} x ${items[0].qty}: ${changed.each} each = ${paid}`), mails[0].body);
console.log(`\nquantity changed to ${changed.qty} while sending: posted ${items[0].qty}, sent screen x ${items[0].qty}, "${sentTotal}"`);

// ---- run 5: a refused field: the reason stands under the field, and both stay in view when the keyboard leaves 400 px ----
posts.length = 0;
page = await open();
await pick(page, 0, 1);
// Two fields, both required, both with the name's rules: labels, autocomplete, limit.
assert.deepEqual(await Promise.all(['Your name', 'Store name'].map((l) => page.getByLabel(l, { exact: true }).evaluate((e) => [e.name, e.type, e.autocomplete, e.required, e.maxLength]))),
  [['name', 'text', 'name', true, 80], ['store', 'text', 'organization', true, 80]]);
const good = { name: 'Mary', store: 'J&J Cards', phone: '555 010 0142', email: 'mary@buyers.test' };
await fill(page, good);
for (const [key, label, value, words] of [
  ['name', 'Your name', 'Cards @ Tampa', 'Please leave out the @ sign.'],
  ['name', 'Your name', 'St.Pete Cards', 'Please leave out web addresses, and put a space after a period: St. Pete, not St.Pete.'],
  ['name', 'Your name', '*Cards* _Tampa_ 🔥', 'Please leave out * _ 🔥 from your name.'],
  ['name', 'Your name', 'Cards\u200b Tampa', 'It has a character that cannot be seen. Please delete it all and type it again.'],
  ['name', 'Your name', '   ', 'Please enter your name.'],
  ['store', 'Store name', 'Cards @ Tampa', 'Please leave out the @ sign.'],
  ['name', 'Your name', 'Bob.com', 'Please leave out web addresses, and put a space after a period: St. Pete, not St.Pete.'],
  ['store', 'Store name', 'https://PokeShop.com', 'Please write it without https:// or www., like this: PokeShop.com.'],
  ['store', 'Store name', 'WWW.PokeShop.com', 'Please write it without https:// or www., like this: PokeShop.com.'],
  ['store', 'Store name', 'info@PokeShop.com', 'Please leave out the @ sign.'],
  ['store', 'Store name', 'Cards \u201cN\u201d\u00ae🔥', 'Please leave out 🔥 from your store name.'],
  ['store', 'Store name', '*Cards* _Tampa_ 🔥', 'Please leave out * _ 🔥 from your store name.'],
  ['store', 'Store name', 'Cards\u200b Tampa', 'It has a character that cannot be seen. Please delete it all and type it again.'],
  ['store', 'Store name', '   ', 'Please enter your store name.'],
  ['phone', 'Phone', '010-0142', 'Please enter the whole number with area code, at least 10 digits. This one has 7.'],
  ['email', 'Email', 'mary@buyers', 'It needs a full ending, such as .com. Please correct it, or leave the email empty.'],
]) {
  await page.setViewportSize({ width: 390, height: 844 });
  const field = page.locator(`#form [name=${key}]`);
  await field.fill(value);
  await page.locator('#go').click();
  await page.locator('#err').waitFor({ state: 'visible' });
  const note = page.locator(`#form label:has([name=${key}]) + .err`);
  assert.equal(await note.count(), 1, `no message directly under the ${key} field for ${JSON.stringify(value)}`);
  assert.deepEqual([await note.innerText(), await page.locator('#err').innerText()], [words, `${label}: ${words}`]);
  const state = () => field.evaluate((e) => [e === document.activeElement, e.getAttribute('aria-invalid'), e.getAttribute('aria-describedby')]);
  assert.deepEqual(await state(), [true, 'true', await note.getAttribute('id')]);
  await page.setViewportSize({ width: 390, height: 400 });
  const places = () => field.evaluate((e) => [document.getElementById('bar').getBoundingClientRect().top, e.closest('label').getBoundingClientRect().top, e.closest('label').nextElementSibling.getBoundingClientRect().bottom].map(Math.round));
  await page.waitForFunction((k) => {
    const l = document.querySelector(`#form [name=${k}]`).closest('label');
    return innerHeight === 400 && l.getBoundingClientRect().top >= 0 && l.nextElementSibling.getBoundingClientRect().bottom <= document.getElementById('bar').getBoundingClientRect().top;
  }, key, { timeout: 5000 }).catch(async () => assert.fail(`${key}: not in view; bar top, label top, message bottom: ${await places()}`));
  await field.fill(good[key]);
  assert.deepEqual([await note.isVisible(), ...(await state()).slice(1)], [false, null, null]);
  console.log(`refused ${key} ${JSON.stringify(value)}: "${words}"`);
}
assert.equal(posts.length, 0);

// Real store names go through, and Order sent ends in one period. Each order has its own IP, for the limit of 5 an hour.
for (const [k, [store, inMail = store]] of [['Cards \u2018n\u2019 More', "Cards 'n' More"], ['Cards \u201cN\u201d Collectibles', 'Cards "N" Collectibles'], ['The Card Vault \u2013 Clearwater', 'The Card Vault - Clearwater'],
  ['Game Haven: St Pete'], ["Dragon's Lair Comics & Fantasy\u00ae"], ['PokeShop.com'], ['St.Pete Comics'], ['Bob\u2019s Cards', "Bob's Cards"], ['Card Co.']].entries()) {
  mails.length = 0; posts.length = 0;
  page = await open({ extraHTTPHeaders: { 'CF-Connecting-IP': '198.18.5.' + (k + 1) } });
  await pick(page, 0, 1);
  await fill(page, { ...good, store, email: '' });
  await page.locator('#go').click();
  await page.locator('#thanks:visible, #err:visible').first().waitFor();
  const sentLine = await page.locator('#thanks-name').innerText();
  assert.deepEqual([await page.locator('#err').textContent(), sentLine], ['', `Thank you, Mary, for the order for ${store === 'Card Co.' ? 'Card Co' : store}.`]);
  assert.deepEqual(posts.map((p) => p.status), [200]);
  assert.equal(mails[0].headers.subject, `Pokemon order: ${inMail} (Mary)`);
  assert.ok(mails[0].body.includes(`\nStore: ${inMail}\n`), mails[0].body);
  console.log(`store ${JSON.stringify(store)}: "${sentLine}"`);
  await page.context().close();
}

// ---- run 6: the button under a list opens the other list from its top, with the focus on its tab; a press on a tab moves nothing ----
page = await open();
const listAt = () => page.evaluate(() => {
  const at = (s) => document.querySelector(s).getBoundingClientRect();
  return { scroll: Math.round(document.querySelector('#page').scrollTop), tabs: Math.round(at('#tabs').bottom), first: Math.round(at('.row').top), window: innerHeight };
});
await page.getByRole('button', { name: 'See the 2 products at 85% of market' }).click();
let at = await listAt();
assert.ok(at.tabs > 0 && at.first >= at.tabs && at.first < at.window / 2, 'after the button under the list the first product of the other list is not in view below the tabs: ' + JSON.stringify(at));
assert.deepEqual([await page.locator('.tab').evaluateAll((all) => all.map((b) => [b.ariaSelected, b === document.activeElement])), await page.locator('.row').count()], [[['false', false], ['true', true]], 2]);
const before = await listAt();
await page.getByRole('tab').nth(0).click();
at = await listAt();
assert.deepEqual(at, before, 'the page moved though the top of the list was in view');
assert.equal(await page.getByRole('button', { name: 'See the 2 products at 85% of market' }).count(), 1);
console.log('\nthe button under the list: the other list from its top, first product in view; a press on a tab leaves the page at ' + at.scroll);

// ---- run 7: the tap that ends the typing of a quantity also opens the tab; a keyboard user stays on the tab ----
page = await open();
await page.locator('.row input').first().click();
await page.keyboard.press('ControlOrMeta+a');
await page.keyboard.type('1');
await page.getByRole('tab').nth(1).click();
const tabs = () => page.locator('.tab').evaluateAll((all) => all.map((b) => [b.getAttribute('aria-selected'), b.querySelector('.n')?.checkVisibility() ? b.querySelector('.n').textContent : '']));
assert.deepEqual(await tabs(), [['false', '1'], ['true', '']], 'one click on the second tab right after typing a quantity');
await page.getByRole('tab').nth(0).focus();
await page.keyboard.press('Enter');
assert.deepEqual([await tabs(), await page.evaluate(() => [...document.querySelectorAll('.tab')].indexOf(document.activeElement))], [[['true', '1'], ['false', '']], 0]);
// Keys between the tabs (WAI-ARIA tabs): Left/Right open the previous/next tab and wrap, Home/End the first/last; the focus moves with them
// and only the open tab is in the Tab order, so Tab goes on to the list.
const keyed = () => page.locator('.tab').evaluateAll((all) => [all.findIndex((b) => b.ariaSelected === 'true'), all.indexOf(document.activeElement), all.map((b) => b.tabIndex)]);
for (const [key, to] of [['ArrowRight', 1], ['End', 1], ['Home', 0], ['ArrowLeft', 1]]) {
  await page.keyboard.press(key);
  assert.deepEqual(await keyed(), [to, to, [0, 1].map((k) => (k === to ? 0 : -1))], 'after ' + key);
}
await page.keyboard.press('Tab');
assert.equal(await page.evaluate(() => document.activeElement.closest('#panel .row') !== null), true, 'Tab from the open tab goes to the list');
console.log('typed a quantity, then one click on the other tab: it opens and the quantity counts; Enter on a tab keeps the focus there; Right, End, Home, Left and Tab work');

// ---- run 8: the script does not parse (an old iPhone): after 6 seconds CSS alone shows the phone number, also with reduced motion ----
const LATE = 'The list is not loading. Reload the page, or call Rahim at (650) 484-6374 to ask what is in stock.';
for (const reducedMotion of ['no-preference', 'reduce']) {
  page = await open({ broken: true, reducedMotion });
  assert.equal(await page.evaluate(() => typeof sendOrder), 'undefined');
  // The animations' own clock, set by hand: just before 6 seconds, then 6 seconds.
  const texts = await page.evaluate(() => {
    const all = document.getAnimations();
    return [5999, 6000].map((ms) => { all.forEach((a) => { a.pause(); a.currentTime = ms; }); return document.querySelector('#status').innerText.trim(); });
  });
  assert.deepEqual(texts, ['Loading the product list…', LATE]);
  assert.equal(await page.locator('#status a').getAttribute('href'), 'tel:+16504846374');
}
console.log('script that does not parse: the phone number shows at 6 seconds');

// ---- run 9: no replaceChildren (iPhone Safari 13.4 to 13.7): the list loads and an order goes through ----
let sentOrder;
page = await open({ before: async (context) => {
  await context.addInitScript(() => { for (const C of [Element, Document, DocumentFragment]) delete C.prototype.replaceChildren; });
  await context.route('**/api/order', (route) => { if (route.request().method() === 'GET') return route.continue(); sentOrder = route.request().postDataJSON(); return route.fulfill({ json: { ok: true } }); });
} });
const old = await pick(page, 0, 1);
await fill(page, { name: 'Mary', store: 'J&J Cards', phone: '555 010 0142' });
await page.locator('#go').click();
await page.locator('#thanks').waitFor({ state: 'visible' });
assert.deepEqual(sentOrder.items.map((i) => [i.tab, i.name, i.qty, usd(Math.round(i.priceEach * 100))]), [[old.tab, old.name, 1, old.each]]);
assert.deepEqual(await page.locator('#thanks-cart li').allInnerTexts(), [`${old.name}\n1 at ${old.each} each, ${old.tab} of market\n${old.each}`]);
console.log('no replaceChildren: ' + old.name + ' picked and sent');

// ---- run 10: a quantity counts while it is typed, so leaving the field moves nothing and the order holds what the page shows ----
let typedOrders = [];
page = await open({ before: (context) => context.route('**/api/order', (route) => { if (route.request().method() === 'GET') return route.continue(); typedOrders.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true } }); }) });
await fill(page, { name: 'Mary', store: 'J&J Cards', phone: '555 010 0142' });
const box = page.locator('.row input').nth(rowWith(2, 'run 10'));
const stock = Number(await box.getAttribute('max'));
const retype = async (keys) => { await box.click(); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.press('Delete'); await page.keyboard.type(keys); };
// The quantity in the cart, on the tab, in the bar and in the saved picks, and where Send order is on the page.
const counted = () => page.evaluate(() => {
  const n = (s) => { const e = document.querySelector(s); return !e || e.hidden ? 0 : Number((e.textContent.match(/\d+/) || [0])[0]); };
  return { cart: Number(document.querySelector('#cart input')?.value || 0), tab: n('.tab .n'), bar: n('#bar'), saved: JSON.parse(sessionStorage.getItem('picks') || '[]').reduce((s, p) => s + p[2], 0), send: document.querySelector('#go').getBoundingClientRect().top + document.querySelector('#page').scrollTop };
});
const capOf = (input) => input.evaluate((e) => e.closest('li').querySelector('.cap').textContent);
for (const [keys, want] of [['2', 2], ['', 0], ['0', 0], ['-3', 0], ['2.5', 2], [String(stock + 1), stock]]) {
  await retype(keys);
  const typing = await counted();
  assert.deepEqual({ ...typing, send: 0, field: await box.inputValue() }, { cart: want, tab: want, bar: want, saved: want, send: 0, field: keys === '' ? '' : String(want) }, `typed ${JSON.stringify(keys)}, still in the field`);
  assert.equal(await capOf(box), Number(keys) > stock ? `Only ${stock} in stock.` : '');
  assert.equal(await box.evaluate((e) => e === document.activeElement), true);
  await box.evaluate((e) => e.blur());
  assert.deepEqual([await counted(), await box.inputValue()], [typing, String(want)], `typed ${JSON.stringify(keys)}, then left the field`);
}
await retype('');
await page.locator('#go').click();
assert.match(await page.locator('#err').innerText(), /^Pick at least one product/);
await retype(String(stock + 1));
await page.locator('#go').click();
await page.locator('#thanks').waitFor({ state: 'visible' });
assert.deepEqual(typedOrders.map((o) => o.items.map((i) => i.qty)), [[stock]]);
console.log(`typed quantities count at once, leaving the field moves nothing; typed ${stock + 1} of ${stock} in stock: the order holds ${stock}`);

// The order's own lines: minus, plus and a typed quantity change the line, the card, the bar, the total and the saved picks; 0 takes the line out.
typedOrders = [];
page = await open({ before: (context) => context.route('**/api/order', (route) => { if (route.request().method() === 'GET') return route.continue(); typedOrders.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true } }); }) });
const [a, b] = [rowWith(3, 'the order lines'), rowWith(2, 'the order lines', rowWith(3, 'the order lines'))].sort((x, y) => x - y);
const [pa, pb] = [await pick(page, a, 1), await pick(page, b, 2)];
const inOrder = (name) => page.locator('#cart li').filter({ hasText: name });
// What every place says, for `qa` of the first product and `qb` of the second; the page has to agree with itself.
const agree = async (qa, qb, what) => {
  const lines = [[pa, qa], [pb, qb]].filter(([, q]) => q);
  const sum = usd(lines.reduce((s, [p, q]) => s + cents(p.each) * q, 0));
  const shown = await page.evaluate(() => [[...document.querySelectorAll('#cart li')].map((li) => [li.querySelector('.n').firstChild.textContent, li.querySelector('input').value, li.querySelector('.sum').textContent]),
    JSON.parse(sessionStorage.getItem('picks')).map((p) => p.slice(1))]);
  assert.deepEqual(shown, [lines.map(([p, q]) => [p.name, String(q), usd(cents(p.each) * q)]), lines.map(([p, q]) => [p.name, q])], what);
  assert.deepEqual(await Promise.all([a, b].map((k) => page.locator('.row input').nth(k).inputValue())), [String(qa), String(qb)], what + ': the cards');
  assert.deepEqual([await barText(page), await page.locator('#total b').innerText()], [[qa + qb + (qa + qb === 1 ? ' item' : ' items'), sum], sum], what + ': the bar and the total');
};
await agree(1, 2, 'picked on the cards');
await inOrder(pa.name).getByRole('button', { name: /^One more/ }).click();
await agree(2, 2, 'plus in the order');
await inOrder(pa.name).getByRole('button', { name: /^One less/ }).click();
await agree(1, 2, 'minus in the order');
const typed = inOrder(pa.name).locator('input');
await typed.click();
await page.keyboard.press('ControlOrMeta+a');
await page.keyboard.type('99');
const most = FIRST[a].qty;
await agree(most, 2, 'typed 99 in the order');
assert.deepEqual([await capOf(typed), await typed.evaluate((e) => e === document.activeElement)], [`Only ${most} in stock.`, true]);
// Emptied: it counts as 0 at once, the line stays for the next digit, and Send order does not move when the field is left.
await page.keyboard.press('ControlOrMeta+a');
await page.keyboard.press('Delete');
assert.deepEqual([await typed.inputValue(), await page.locator('#cart li').count(), await barText(page)], ['', 2, ['2 items', usd(cents(pb.each) * 2)]]);
await page.keyboard.type('2');
await agree(2, 2, 'emptied, then typed 2');
await page.keyboard.press('ControlOrMeta+a');
await page.keyboard.press('Delete');
assert.deepEqual(await typed.evaluate((e) => { const at = () => document.querySelector('#go').getBoundingClientRect().top; const was = at(); e.blur(); return at() - was; }), 0);
await page.locator('#cart li').nth(1).waitFor({ state: 'detached' });
await agree(0, 2, 'left empty: the line is gone');
// Minus down to 0: the total and the bar go at once, the line a moment later; the focus goes to the heading, not to the top of the page.
await inOrder(pb.name).getByRole('button', { name: /^One less/ }).focus();
await page.keyboard.press('Enter');
await agree(0, 1, 'minus with the keyboard');
await page.keyboard.press('Enter');
assert.deepEqual([await page.locator('#totals').isVisible(), await page.locator('#bar').isVisible(), await page.evaluate(() => document.activeElement.id)], [false, false, 'order-h']);
await page.locator('#cart li').waitFor({ state: 'detached' });
assert.deepEqual([await page.locator('#cart li').count(), await page.locator('#cart-empty').isVisible(), await page.evaluate(() => document.activeElement.id)], [0, true, 'order-h']);
// Three quick taps on minus at one spot, on a line of 2: the third meets the same line, not the product that moves up after it.
await pick(page, a, 2);
await pick(page, b, 2);
const spot = await inOrder(pa.name).getByRole('button', { name: /^One less/ }).evaluate((e) => { e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
for (let i = 0; i < 3; i++) await page.mouse.click(...spot);
assert.equal(await page.locator('#cart li').count(), 2, 'the emptied line is gone before a quick extra tap');
assert.deepEqual(await barText(page), ['2 items', usd(cents(pb.each) * 2)]);
await page.locator('#cart li').nth(1).waitFor({ state: 'detached' });
await agree(0, 2, 'three quick taps on a line of 2');
// Slower: four taps 140 ms apart on a line of 1. The last comes more than 400 ms after the line reached 0, and still meets that line, because each tap holds it.
await pick(page, a, 1);
await inOrder(pa.name).getByRole('button', { name: /^One less/ }).evaluate((e) => e.scrollIntoView({ block: 'center' }));
const slow = await inOrder(pa.name).getByRole('button', { name: /^One less/ }).evaluate((e) => { const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
for (let i = 0; i < 4; i++) { if (i) await page.waitForTimeout(140); await page.mouse.click(...slow); }
assert.deepEqual(await page.evaluate(() => [[...document.querySelectorAll('#cart input')].map((i) => i.value), JSON.parse(sessionStorage.getItem('picks')).map((p) => p[2])]), [['0', '2'], [2]], 'four taps 140 ms apart: the emptied line is held and not saved, the next product is untouched');
assert.deepEqual([await barText(page), await page.locator('#total b').innerText()], [['2 items', usd(cents(pb.each) * 2)], usd(cents(pb.each) * 2)]);
await page.locator('#cart li').nth(1).waitFor({ state: 'detached' });
await agree(0, 2, 'four taps 140 ms apart on a line of 1');
await page.locator('.row').nth(b).getByRole('button', { name: /^One less/ }).click({ clickCount: 2 });
// Sent while an emptied line still stands there: it is not in the order.
await pick(page, a, 1);
await pick(page, b, 1);
await inOrder(pb.name).getByRole('button', { name: /^One more/ }).click();
await fill(page, { name: 'Mary', store: 'J&J Cards', phone: '555 010 0142' });
const lineWas = await page.evaluate((name) => { // in one go, so the 400 ms are not over
  const li = [...document.querySelectorAll('#cart li')].find((l) => l.querySelector('.n').firstChild.textContent === name);
  li.querySelector('button').click();
  document.querySelector('#go').click();
  return [li.isConnected, li.querySelector('input').value];
}, pa.name);
assert.deepEqual(lineWas, [true, '0']);
await page.locator('#thanks').waitFor({ state: 'visible' });
assert.deepEqual(typedOrders.map((o) => o.items.map((i) => [i.name, i.qty])), [[[pb.name, 2]]]);
assert.equal(await page.locator('#thanks-cart li').count(), 1);
console.log('quantities changed, typed, emptied and removed in the order: the line, the card, the bar, the total, the saved picks and the sent order agree');

// Review order leads to the order, so it is gone while the order is on screen and back at the products; the bar, the count and the total stay where they are.
page = await open();
await pick(page, 0, 1);
const review = page.getByRole('link', { name: 'Review order' }); // by its role: a hidden link has none and is not in the Tab order
const barBox = () => page.locator('#bar').evaluate((e) => { const r = e.getBoundingClientRect(); return [r.top, r.height, e.querySelector('#bar-text').innerText]; });
const sees = (state, where) => review.waitFor({ state, timeout: 3000 }).catch(() => assert.fail(`Review order should be ${state} ${where}`));
const barWas = await barBox();
await sees('visible', 'at the products');
await review.focus();
await page.keyboard.press('Enter');
await sees('hidden', 'at the top of the order');
assert.deepEqual(await barBox(), barWas);
await page.keyboard.press('Tab');
assert.ok(await page.evaluate(() => document.activeElement.closest('#order') !== null), 'Tab after Review order goes on in the order');
await page.locator('#go').scrollIntoViewIfNeeded();
await page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok))));
assert.equal(await review.count(), 0, 'Review order is there beside Send order');
// Partly on screen: with only the white edge above "Your order" in view the button is there; with the heading in view it is not.
const headingAt = (px) => page.locator('#order-h').evaluate((e, px) => { const p = document.querySelector('#page'); p.scrollTop += e.getBoundingClientRect().top - p.getBoundingClientRect().bottom + px; }, px); // px of the page from the heading's top down to the bar
await headingAt(-5);
await sees('visible', 'with only the edge of the order in view');
await headingAt(100);
await sees('hidden', 'with the heading of the order in view');
assert.deepEqual(await barBox(), barWas);
// An empty order has no bar; a first pick made while the order is on screen brings the bar without the button.
await inOrder(await page.locator('#cart .n').evaluate((e) => e.firstChild.textContent)).getByRole('button', { name: /^One less/ }).evaluate((e) => e.click());
assert.equal(await page.locator('#bar').isVisible(), false);
await headingAt(100);
await page.locator('.row').first().getByRole('button', { name: /^One more/ }).evaluate((e) => e.click());
await page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(ok, 100))))); // the bar takes height from the page, and the observer answers after that
assert.deepEqual([await page.locator('#bar').isVisible(), await review.count()], [true, 0], 'bar, Review order: the heading is still in view above the new bar');
await page.locator('.row').first().scrollIntoViewIfNeeded();
await sees('visible', 'back at the products');
assert.deepEqual(await barBox(), barWas);
// A browser with no IntersectionObserver keeps the button.
page = await open({ before: (context) => context.addInitScript(() => { delete window.IntersectionObserver; }) });
await pick(page, 0, 1);
await page.getByRole('link', { name: 'Review order' }).click();
await page.locator('#go').scrollIntoViewIfNeeded();
assert.equal(await page.getByRole('link', { name: 'Review order' }).count(), 1);
console.log('Review order: gone while the order is on screen, back at the products; the bar does not move');

// Back after Review order: the same place among the products, with the focus on the button; Forward: the order; one more Back leaves the store.
page = await open();
const outside = dev.base + '/snapshot.json'; // a page before the store: Firefox keeps no entry for the empty first one
await page.goto(outside);
await page.goto(dev.base + '/');
await page.locator('.row').first().waitFor();
const toOrder = page.getByRole('link', { name: 'Review order' }); // `review` above belongs to an earlier page
const shows = (state, where) => toOrder.waitFor({ state, timeout: 3000 }).catch(() => assert.fail(`Review order should be ${state} ${where}`));
await page.locator('.row').nth(7).evaluate((e) => e.scrollIntoView({ block: 'center' }));
await pick(page, 7, 1);
const place = () => page.evaluate(() => { const p = document.querySelector('#page').getBoundingClientRect(), at = (s) => document.querySelector(s).getBoundingClientRect(); return { path: location.pathname + location.hash, scroll: Math.round(document.querySelector('#page').scrollTop), orderTop: Math.round(at('#order').top - p.top), focus: document.activeElement.id, entries: history.length }; });
const reaches = (hash) => page.waitForFunction((h) => location.hash === h, hash);
const started = await place();
await toOrder.click();
await reaches('#order');
const atOrder = await place();
assert.deepEqual([atOrder.path, atOrder.orderTop, atOrder.entries], ['/#order', 8, started.entries + 1]); // 8 px: the scroll-padding of #page; one entry, as any link to a place on the page
await shows('hidden', 'at the order'); // a frame or two after the press; a Back before that, faster than a person, finds the place but can lose the focus
await page.goBack();
await reaches('');
await shows('visible', 'after Back');
assert.deepEqual(await place(), { ...started, focus: 'review', entries: started.entries + 1 }, 'Back after Review order');
await page.goForward();
await reaches('#order');
assert.deepEqual([(await place()).orderTop, await page.locator('#cart li').count()], [8, 1], 'Forward leads to the order again');
// Pressed again at the order, after a walk back up to the products by hand: still one entry, and Back leads to the place of the last press.
const again = async (n) => {
  await page.locator('.row').nth(n).evaluate((e) => e.scrollIntoView());
  await shows('visible', 'back at the products by hand');
  const { scroll } = await place();
  await toOrder.click();
  await shows('hidden', 'at the order again');
  assert.deepEqual([(await place()).path, (await place()).entries], ['/#order', started.entries + 1]);
  return scroll;
};
const second = await again(3);
assert.notEqual(second, started.scroll);
await page.goBack();
await reaches('');
assert.equal((await place()).scroll, second, 'Back after a second press');
await page.goForward();
await reaches('#order');
const third = await again(12);
// A reload at the order keeps the picks, and Back from there still leads to the place among the products.
await Promise.all([page.waitForEvent('load'), page.evaluate(() => { setTimeout(() => location.reload(), 0); })]); // as a person does: page.reload() adds a history entry in Firefox
await page.locator('.row').first().waitFor();
assert.deepEqual([(await place()).path, await page.locator('#cart li').count()], ['/#order', 1]);
await page.goBack();
await reaches('');
assert.equal((await place()).scroll, third, 'Back after a reload at the order');
await page.goBack();
assert.equal(page.url(), outside, 'one Back from the products leaves the store');
console.log('Back after Review order: the same place among the products, also after a reload at the order; Forward: the order; no extra step');
// Back and Forward on Order sent, with an order longer than the window: the screen stays at its top, with the focus on its heading.
page = await open({ before: (context) => context.route('**/api/order', (route) => route.fulfill({ json: { ok: true } })) });
for (let n = 0; n < 8; n++) await pick(page, n, 1);
await page.getByRole('link', { name: 'Review order' }).click();
await fill(page, { name: 'Mary', store: 'J&J Cards', phone: '555 010 0142' });
await page.locator('#go').click();
await page.locator('#thanks').waitFor({ state: 'visible' });
const sentScreen = () => page.evaluate(() => { const p = document.querySelector('#page'); return [p.scrollTop, p.scrollHeight > p.clientHeight, document.activeElement.id, document.querySelector('#bar').hidden]; });
for (const [move, hash] of [[null, '#order'], ['goBack', ''], ['goForward', '#order']]) {
  if (move) await page[move]();
  await reaches(hash);
  assert.deepEqual(await sentScreen(), [0, true, 'thanks-h', true], 'Order sent after ' + (move || 'sending'));
}
console.log('Back and Forward on Order sent: nothing moves');

// Phones of 390 and 320 px: nothing is wider than the window, and the bar begins where the page ends.
for (const width of [390, 320]) {
  page = await open({ viewport: { width, height: 568 } });
  await pick(page, 0, 1);
  const box = await page.evaluate(() => { const p = document.querySelector('#page'), r = p.getBoundingClientRect(), bar = document.querySelector('#bar').getBoundingClientRect(); return { wide: [document.documentElement.scrollWidth - innerWidth, p.scrollWidth - p.clientWidth], gap: bar.top - r.bottom, end: bar.bottom - innerHeight }; });
  assert.deepEqual(box, { wide: [0, 0], gap: 0, end: 0 }, width + ' px');
}
console.log('390 and 320 px: no sideways scroll, the bar has its own row under the page');

// A quantity field at the bottom edge of a short window (a phone with its keyboard open): the bar that comes with the first key does not cover it.
page = await open({ viewport: { width: 390, height: 400 } });
const low = page.locator('.row input').nth(3);
await low.evaluate((e) => { document.querySelector('#page').scrollBy(0, e.getBoundingClientRect().bottom - innerHeight + 2); });
await low.focus();
await page.keyboard.type('1');
await page.waitForFunction(() => document.activeElement.getBoundingClientRect().bottom <= document.getElementById('bar').getBoundingClientRect().top, null, { timeout: 3000 })
  .catch(async () => assert.fail('the bar covers the field being typed in; field bottom, bar top: ' + await low.evaluate((e) => [e.getBoundingClientRect().bottom, document.getElementById('bar').getBoundingClientRect().top].map(Math.round))));
console.log('a quantity field at the bottom edge stays above the bar');
// After several quick Tabs Firefox puts an older scroll position back, once the focused control had come into view. Here the test does that, in any browser:
// the control is in view again a frame later.
const back = await page.evaluate(() => new Promise((ok) => {
  const p = document.querySelector('#page'), go = document.querySelector('#go'), whole = () => { const r = go.getBoundingClientRect(); return r.top >= 0 && r.bottom <= document.querySelector('#bar').getBoundingClientRect().top; };
  p.scrollTop = 0;
  p.addEventListener('focusin', () => { const came = whole(); p.scrollTop = 0; const gone = !whole(); requestAnimationFrame(() => requestAnimationFrame(() => ok([came, gone, whole()]))); }, { once: true });
  go.focus({ preventScroll: true });
}));
assert.deepEqual(back, [true, true, true], 'Send order focused: came into view, was put out of it, is back in it');
console.log('a focused control that the browser scrolls away again comes back into view');

// ---- run 11: a list with no products has no tab; the first list with products opens; with none, the phone number ----
// The daily file can hold rows with quantity 0, which the page leaves out: here each list starts with one.
const SNAP = { ...FIXED, portfolios: FIXED.portfolios.map((p) => ({ ...p, items: [{ ...p.items[0], name: 'Sold out row', qty: 0 }, ...p.items] })) };
const [P80, P85] = ['Pops min 80%', 'Pops min 85%'].map((name) => SNAP.portfolios.find((p) => p.name === name));
const without = (...empty) => ({ ...SNAP, portfolios: SNAP.portfolios.map((p) => (empty.includes(p.name) ? { ...p, items: [] } : p)) });
// Serves `snap` as snapshot.json; `saved` is put in the browser tab's saved picks first. Ready once the loaded list has replaced "Loading".
const openWith = (snap, saved) => open({ wait: '.row, #panel > p:not(#status)', before: async (context) => {
  await context.route('**/snapshot.json', (route) => route.fulfill({ json: snap }));
  if (saved) await context.addInitScript((s) => sessionStorage.setItem('picks', s), JSON.stringify(saved));
} });
const tabTexts = (page) => page.getByRole('tab').evaluateAll((all) => all.map((b) => [b.getAttribute('aria-selected'), b.querySelector('.t').textContent, b.querySelector('.c').textContent]));
const n80 = inStock(P80).length;
const changedLine = (page) => page.locator('#changed span').allInnerTexts();

// 85% empty: only the 80% tab, open; a saved pick from the 85% list is not restored and is named by the order, one from the 80% list is.
const [first85, first80] = [inStock(P85)[0].name.trim(), inStock(P80)[0].name.trim()];
page = await openWith(without(P85.name), [[P85.name, first85, 1], [P80.name, first80, 1]]);
assert.deepEqual(await tabTexts(page), [['true', '80% of market', n80 + ' products']]);
assert.equal(await page.locator('.row').count(), n80);
assert.deepEqual(await page.locator('#cart .n').allInnerTexts(), [first80 + '\n' + (await pick(page, 0, 0)).each + ' each, 80% of market']);
assert.deepEqual([await effectLine(page), await page.locator('.other').count()], [effect('80%'), 0]); // no other list, so no button to it
assert.equal(await page.locator('#rates').isVisible(), false, 'one list: no line about the two');
assert.deepEqual(await changedLine(page), ['No longer in stock: ' + first85]);
console.log(`\n85% list empty: one tab, "80% of market / ${n80} products", open; saved 85% pick dropped and named, saved 80% pick kept`);

// 80% empty: the page opens on the 85% tab, and an order from it reaches the function and the mail as before.
mails.length = 0; posts.length = 0;
page = await openWith(without(P80.name));
assert.deepEqual(await tabTexts(page), [['true', '85% of market', inStock(P85).length + ' products']]);
assert.deepEqual([await effectLine(page), await page.locator('.other').count()], [effect('85%'), 0]);
assert.equal(await page.locator('#rates').isVisible(), false, 'one list: no line about the two');
const p85 = await pick(page, 0, 1);
assert.equal(p85.tab, '85%');
await fill(page, { name: 'Mary', store: 'J&J Cards', phone: '555 010 0142' });
const sending = page.waitForRequest('**/api/order');
await page.locator('#go').click();
await page.locator('#thanks').waitFor({ state: 'visible' });
const sent85 = (await sending).postDataJSON().items;
assert.deepEqual(sent85.map((i) => [i.tab, i.portfolio, i.name, i.qty, usd(Math.round(i.priceEach * 100))]), [['85%', P85.name, p85.name, 1, p85.each]]);
assert.deepEqual(posts, [{ method: 'POST', status: 200, answer: '{"ok":true}' }]);
assert.ok(mails.length === 1 && mails[0].body.includes(`- [85%] ${p85.name} x 1: ${p85.each} each = ${p85.each}`), mails[0]?.body);
console.log(`80% list empty: opens on "85% of market"; ${p85.name} x 1 at ${p85.each} sent, 200, in the mail`);

// Both empty: no tab row, and the panel says nothing is in stock, with Rahim's number to call.
page = await openWith(without(P80.name, P85.name));
assert.deepEqual([await page.getByRole('tab').count(), await page.locator('#tabs').isVisible(), await page.locator('#effect').isVisible(), await page.locator('#rates').isVisible()], [0, false, false, false]);
const saysInStock = async (page) => [/in stock/i.test(await page.locator('header').innerText()), await page.getByRole('heading', { level: 2, name: 'In stock now' }).count()];
assert.deepEqual(await saysInStock(page), [false, 0], 'nothing is in stock, and the page says it is');
assert.equal(await page.locator('#panel').innerText(), 'Nothing is in stock right now. Call Rahim at (650) 484-6374 to ask what is coming in.');
assert.equal(await page.locator('#panel a').getAttribute('href'), 'tel:+16504846374');
console.log('both lists empty: no tabs; "' + await page.locator('#panel').innerText() + '"');

// The list does not load: the phone number, and nothing says "in stock". With products both the top and the hidden heading say it.
page = await open({ wait: '#status.failed', before: (context) => context.route('**/snapshot.json', (route) => route.fulfill({ status: 500, body: '' })) });
assert.equal((await page.locator('#status').innerText()).trim(), LATE);
assert.deepEqual(await saysInStock(page), [false, 0], 'the list did not load, and the page says something is in stock');
page = await open();
assert.deepEqual(await saysInStock(page), [true, 1]);

// Only products with no price: nothing is in stock, and no list has a tab.
page = await openWith({ ...SNAP, portfolios: SNAP.portfolios.map((p) => ({ ...p, items: UNPRICED })) });
assert.deepEqual([await page.getByRole('tab').count(), await page.locator('.row').count(), await saysInStock(page)], [0, 0, [false, 0]]);
console.log('"in stock" is said only with products on the page; a product with no price is not in the store');

// ---- run 12: after a refresh, saved picks that are gone or above the new stock are named by the order; the rest is kept and sent ----
const LEFT_OPEN = 'The stock has changed since the page was opened: reload the page to see what is left.';
const two80 = inStock(P80).filter((i) => i.qty >= 2);
assert.ok(two80.length >= 5, `run 12 needs 5 products with 2 or more in stock on the 80% tab; found ${two80.length}, the most any product there has is ${Math.max(0, ...inStock(P80).map((i) => i.qty))}`);
const [gone, lower, raised, kept1, twin] = two80;
const HTML_NAME = '<img src=x onerror=alert(1)> & <b>Bold</b>';
const refreshed = { ...SNAP, portfolios: SNAP.portfolios.map((p) => (p !== P80 ? p : { ...p, items: p.items.filter((i) => i !== gone)
  .map((i) => (i === lower ? { ...i, qty: 1 } : i === raised ? { ...i, qty: i.qty + 5 } : i)).concat({ ...twin, qty: 1 }) })) }; // `twin`: two products, one name
mails.length = 0; posts.length = 0;
page = await openWith(refreshed, [[P80.name, gone.name.trim(), 1], [P80.name, lower.name.trim(), 2], [P80.name, HTML_NAME, 1], [P80.name, raised.name.trim(), 2], [P80.name, kept1.name.trim(), 1], [P80.name, twin.name.trim(), 2], [P80.name, twin.name.trim(), 1], [P80.name, 'Dash', 1], [P80.name, 'Zero', 2]]); // both twins were picked: one line
assert.deepEqual(await changedLine(page), ['No longer in stock: ' + gone.name.trim(), 'Only 1 left: ' + lower.name.trim(), 'No longer in stock: ' + HTML_NAME,
  'Check your pick: ' + twin.name.trim() + ' (more than one product now has this name)', 'No longer in stock: Dash', 'No longer in stock: Zero']);
assert.deepEqual(await page.locator('.row.picked .name').allInnerTexts(), [lower, raised, kept1].map((i) => i.name.trim())); // neither twin is picked
assert.equal(await page.locator('#changed *:not(span)').count(), 0);
const kept = await page.locator('#cart .n').evaluateAll((all) => all.map((d) => d.firstChild.textContent));
assert.deepEqual(kept, [lower, raised, kept1].map((i) => i.name.trim()));
const shownTotal = (await page.locator('#total').innerText()).replace(/\s+/g, ' ');
await fill(page, { name: 'Mary', store: 'J&J Cards', phone: '555 010 0142' });
const sendingKept = page.waitForRequest('**/api/order');
await page.locator('#go').click();
await page.locator('#thanks').waitFor({ state: 'visible' });
const sentKept = (await sendingKept).postDataJSON().items;
assert.deepEqual(sentKept.map((i) => [i.name, i.qty]), [[lower.name.trim(), 1], [raised.name.trim(), 2], [kept1.name.trim(), 1]]);
assert.deepEqual(posts.map((p) => p.status), [200]);
assert.ok(mails[0].body.includes(shownTotal.replace('Total if you keep everything', 'Total:')), shownTotal + '\n' + mails[0].body);
console.log(`saved picks after a refresh: "${(await changedLine(page)).join(' | ')}"; sent ${sentKept.length} lines, "${shownTotal}" in the mail`);

// Page left open: the function's refusal says the stock changed and to reload. Its snapshot does not hold the made-up product, nor 1 more of `raised`.
mails.length = 0; posts.length = 0;
page = await openWith({ ...SNAP, portfolios: SNAP.portfolios.map((p) => (p !== P80 ? p : { ...p, items: [{ ...raised, name: 'Sold this morning', qty: 1 }, ...p.items.map((i) => (i === raised ? { ...i, qty: i.qty + 1 } : i))] })) });
await pick(page, 0, 1);
await fill(page, { name: 'Mary', store: 'J&J Cards', phone: '555 010 0142' });
await page.locator('#go').click();
await page.locator('#err').waitFor({ state: 'visible' });
assert.equal(await page.locator('#err').innerText(), 'Your order was not sent. A product in the order is not on the list now. ' + LEFT_OPEN);
await page.locator('.row').getByRole('button', { name: 'One less Sold this morning' }).click();
await pick(page, inStock(P80).indexOf(raised) + 1, raised.qty + 1);
await page.locator('#go').click();
await page.waitForFunction(() => document.getElementById('err').textContent.startsWith('Your order was not sent. A quantity'));
assert.equal(await page.locator('#err').innerText(), 'Your order was not sent. A quantity is more than what is in stock now. ' + LEFT_OPEN);
assert.deepEqual([posts.map((p) => p.status), mails.length], [[400, 400], 0]);
console.log('page left open: "' + await page.locator('#err').innerText() + '"');

// ---- the minimum order: page and function on both sides of it, for the real amount and others ----
const dollars = (x) => '$' + x.toLocaleString('en-US');
const more = (page, name) => page.locator('.row').filter({ hasText: name }).getByRole('button', { name: /^One more/ }).click();
// What is said to be missing: in the bar, in the order.
const missing = (page) => page.evaluate(() => ['#bar .short', '#total .short'].map((s) => document.querySelector(s)?.textContent ?? ''));
const refusal = (page) => page.evaluate(() => (document.querySelector('#err').hidden ? '' : document.querySelector('#err').textContent));
const who = { name: 'Mary', store: 'J&J Cards', phone: '555 010 0142' };
// The order on the page, sent past the page's own check, as an old or changed page would.
const bare = (page) => page.evaluate(async () => { const items = picked().map(({ portfolio, label, item }) => ({ tab: label, portfolio, name: item.name, qty: item.picked, priceEach: item.price }));
  const r = await fetch('/api/order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Mary', store: 'J&J Cards', phone: '555 010 0142', items }) }); return [r.status, (await r.json()).error || '']; });
for (const x of MINIMUMS) {
  const limit = await startDev({ root: copyProject('min-' + x, x, limitStock(x)) }), min = dollars(x), lack = (c) => `${usd(Math.round(c * 100))} more to reach the ${min} minimum.`;
  mails.length = 0; posts.length = 0;
  page = await open({ base: limit.base });
  const says = await page.locator('.min').allInnerTexts();
  assert.deepEqual(says.map((t) => t.trim().replace(/\s+/g, ' ')), [`Minimum order ${min}.`, `Minimum order ${min}.`, `Minimum order ${min}.`,
    `I only need one box. Rahim doesn't start the car for less than ${min}. Minimum order ${min}. Hand back anything you don't want when it gets there.`]); // the lists, rule 1, the empty order, the complaint
  assert.equal((await page.locator('.board li').first().innerText()).replace(/\s+/g, ' '), `Pick as many as you want. Minimum order ${min}. Nothing is charged online.`);
  assert.deepEqual([await missing(page), await page.locator('#bar').isVisible()], [['', ''], false]);
  await fill(page, who);
  await more(page, 'Half');
  assert.deepEqual(await missing(page), [lack(x / 2), lack(x / 2)]);
  await page.locator('#go').click();
  assert.deepEqual([await refusal(page), await page.locator('#thanks').isVisible(), posts.length], [lack(x / 2), false, 0]);
  // A cent under: the refusal with the old amount is gone, the new one comes with the next press, and the function says no as well.
  await more(page, 'Under');
  assert.deepEqual([await missing(page), await refusal(page)], [[lack(0.01), lack(0.01)], '']);
  await page.locator('#go').click();
  assert.deepEqual([await refusal(page), posts.length, mails.length], [lack(0.01), 0, 0]);
  assert.deepEqual(await bare(page), [400, `The minimum order is ${min}. This order comes to ${usd(x * 100 - 1)}.`]);
  // The bar with both amounts, at 320 px: nothing is wider than the window, the bar begins where the page ends.
  await page.setViewportSize({ width: 320, height: 568 });
  assert.deepEqual(await page.evaluate(() => { const p = document.querySelector('#page'), b = document.querySelector('#bar'), r = b.getBoundingClientRect(); return [p.scrollWidth - p.clientWidth, b.scrollWidth - b.clientWidth, r.top - p.getBoundingClientRect().bottom, r.bottom - innerHeight]; }), [0, 0, 0, 0]);
  await page.setViewportSize({ width: 390, height: 844 });
  // A line taken down to 0 stops counting at once, while it still stands there; a reload counts the saved picks again.
  assert.deepEqual(await page.evaluate(() => { const li = [...document.querySelectorAll('#cart li')].find((l) => l.textContent.startsWith('Under')); li.querySelector('button').click(); return [li.isConnected, document.querySelector('#bar .short').textContent]; }), [true, lack(x / 2)]);
  await page.reload();
  await page.locator('.row').first().waitFor();
  assert.deepEqual(await missing(page), [lack(x / 2), lack(x / 2)]);
  // Exactly the minimum: nothing is missing, and the order goes through.
  await more(page, 'Half');
  assert.deepEqual([await missing(page), await barText(page)], [['', ''], ['2 items', usd(x * 100)]]);
  await fill(page, who);
  mails.length = 0; posts.length = 0;
  await page.locator('#go').click();
  await page.locator('#thanks').waitFor({ state: 'visible' });
  assert.deepEqual([posts.map((p) => p.status), mails.length, mails[0].body.includes('Total: ' + usd(x * 100))], [[200], 1, true]);
  // A page left open from before the minimum sends the order and shows the function's words.
  page = await open({ base: limit.base, before: (context) => context.route(limit.base + '/', async (route) => { const response = await route.fetch(); return route.fulfill({ response, body: (await response.text()).replace(/^const MINIMUM = \d+;/m, 'const MINIMUM = 0;') }); }) });
  await more(page, 'Half');
  assert.deepEqual(await missing(page), ['', '']);
  await fill(page, who);
  await page.locator('#go').click();
  await page.locator('#err').waitFor({ state: 'visible' });
  assert.equal(await refusal(page), `Your order was not sent. The minimum order is ${min}. This order comes to ${usd(x * 50)}.`);
  limit.stop();
  console.log(`minimum ${min}: "${lack(0.01)}" a cent under, refused by page and function; ${usd(x * 100)} sent`);
}

// The whole stock is worth less than the minimum: the page asks for all of it, and all of it goes through.
{
  const few = await startDev({ root: copyProject('min-all', MINIMUM, smallStock(MINIMUM)) }), all = `All our stock together is under the ${dollars(MINIMUM)} minimum, so an order has to take all of it.`;
  posts.length = 0;
  page = await open({ base: few.base });
  await fill(page, who);
  await more(page, 'Half');
  await page.getByRole('tab').nth(1).click();
  for (let i = 0; i < 2; i++) { // without Eighth, then with one of two: not yet all of it, on the page and for the function
    assert.deepEqual([await missing(page), (await bare(page))[0]], [[all, all], 400]);
    await more(page, 'Eighth');
  }
  assert.deepEqual(await missing(page), ['', '']);
  posts.length = 0;
  await page.locator('#go').click();
  await page.locator('#thanks').waitFor({ state: 'visible' });
  assert.deepEqual(posts.map((p) => p.status), [200]);
  few.stop();
  console.log('the whole stock under the minimum: "' + all + '"; all of it was sent');
}

// The project as it is, with the real minimum and the real snapshot: a whole order.
{
  const asIs = await startDev();
  mails.length = 0; posts.length = 0;
  page = await open({ base: asIs.base });
  await fill(page, who);
  let presses = 0;
  for (let t = 0; t < await page.getByRole('tab').count(); t++) {
    await page.getByRole('tab').nth(t).click();
    for (let n = 0; n < await page.locator('.row').count(); n++) for (const plus = page.locator('.row').nth(n).getByRole('button', { name: /^One more/ }); (presses === 0 || (await missing(page))[0]) && await plus.isEnabled(); presses++) await plus.click();
  }
  const total = (await barText(page))[1];
  await page.locator('#go').click();
  await page.locator('#thanks').waitFor({ state: 'visible' });
  assert.deepEqual([posts.map((p) => p.status), mails.length, mails[0].body.includes('Total: ' + total)], [[200], 1, true]);
  asIs.stop();
  console.log(`the project as it is, minimum ${dollars(MINIMUM)}: an order of ${total} went through`);
}

// ---- just landed: what came in during the last 7 Tampa days, newest first ----
const tampa = (ago) => new Date(Date.parse(new Date().toLocaleDateString('sv-SE', { timeZone: 'America/New_York' })) - ago * 864e5).toISOString().slice(0, 10);
const landedOn = (day) => 'Landed ' + new Date(day + 'T12:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
// The fixed stock with a productId on every row and these days, by product name; `out`: sold out.
const withDays = (days, out = []) => ({ ...FIXED, portfolios: FIXED.portfolios.map((p) => ({ ...p, items: p.items.map((i) => ({ ...i, productId: p.name + i.name, landed: days[i.name.trim()] ?? null, qty: out.includes(i.name) ? 0 : i.qty })) })) });
const LANDED = { 'Test Box 5': tampa(0), 'Test Tin 2': tampa(1), 'Test Box 3': tampa(2), 'Test Box 20': tampa(7) };
const NOT_SHOWN = { 'Test Box 6': tampa(8), 'Test Box 7': null, 'Test Box 8': new Date().toDateString(), 'Test Box 9': tampa(-1), 'Test Box sold out': tampa(0), Dash: tampa(0), Zero: tampa(0) };
let stockNow = withDays({ ...LANDED, ...NOT_SHOWN });
const openLanded = (more, options) => open({ ...options, before: async (context) => { await context.route('**/snapshot.json', (route) => route.fulfill({ json: stockNow })); await more?.(context); } });
const strip = () => page.locator('#strip button').allInnerTexts().then((all) => all.map((t) => t.replace(/\s+/g, ' ').trim()));
const tagged = () => page.locator('#strip li').filter({ has: page.locator('.tag') }).locator('.what').allInnerTexts();
const reload = async () => { await page.reload(); await page.locator('.row').first().waitFor(); };

page = await open(); // no product has the field
assert.equal(await page.locator('#landed').isVisible(), false, 'no landed field, no section');

page = await openLanded();
assert.ok(await page.getByRole('heading', { level: 2, name: 'Just landed' }).isVisible());
const eachOn = async (tab, name) => { await page.getByRole('tab').nth(tab).click(); return (await page.locator('.row').filter({ has: page.getByText(name, { exact: true }) }).locator('.price').innerText()).match(/\$[\d,]+\.\d\d/)[0]; };
const wantStrip = [];
for (const [name, day] of Object.entries(LANDED)) wantStrip.push(`${name} ${await eachOn(name.includes('Tin') ? 1 : 0, name)} ${name.includes('Tin') ? '85%' : '80%'} of market ${landedOn(day)}`);
assert.deepEqual(await strip(), wantStrip, 'newest first, each with its price and day; nothing old, undated, later than today, sold out or without a price');
assert.deepEqual(await tagged(), [], 'a first visit has no "New to you"');
const jokes = await page.evaluate(() => JOKES), jokeOf = (day) => jokes[(Date.parse(day) / 864e5) % jokes.length];
assert.equal(await page.locator('#joke').innerText(), jokeOf(tampa(0)));

// A tap: the right list, the whole card in view, the focus on its plus; Enter picks it. First the other list, then one far down the first.
await page.getByRole('tab').nth(0).click();
const landsOn = () => page.evaluate(() => { const e = document.activeElement, row = e.closest('.row')?.getBoundingClientRect(), p = document.querySelector('#page').getBoundingClientRect(); return [document.querySelector('.tab[aria-selected=true] .t').textContent, e.getAttribute('aria-label'), !!row && row.top >= p.top && row.bottom <= p.bottom]; });
for (const [name, tab] of [['Test Tin 2', '85% of market'], ['Test Box 20', '80% of market']]) {
  await page.locator('#strip button').filter({ hasText: name }).click();
  assert.deepEqual(await landsOn(), [tab, 'One more ' + name, true], 'a tap on ' + name);
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#cart .n').filter({ hasText: name }).count(), 1, 'Enter picks ' + name);
}
// All of it picked: plus is off, so the focus is on minus.
for (let i = 0; i < 2; i++) { await page.locator('#strip button').filter({ hasText: 'Test Tin 2' }).click(); await page.keyboard.press('Enter'); }
await page.locator('#strip button').filter({ hasText: 'Test Tin 2' }).click();
assert.deepEqual(await landsOn(), ['85% of market', 'One less Test Tin 2', true]);

// "New to you": on what came since the last visit, once; not again on a product that was sold out in between.
stockNow = withDays({ ...LANDED, ...NOT_SHOWN, 'Test Box 10': tampa(0) }, ['Test Box 10']);
await reload();
assert.deepEqual(await tagged(), []);
stockNow = withDays({ ...LANDED, ...NOT_SHOWN, 'Test Box 10': tampa(0) });
for (const item of stockNow.portfolios[0].items) if (item.name === 'Test Box 10') item.productId = 'never seen';
await reload();
assert.deepEqual(await tagged(), ['Test Box 10'], '"New to you" on the one that came since the last visit');
const full = stockNow;
for (const [what, stock] of [['the next visit', full], ['a visit while it is sold out', withDays({ ...LANDED, ...NOT_SHOWN }, ['Test Box 10'])], ['the visit after that', full]]) {
  stockNow = stock;
  await reload();
  assert.deepEqual(await tagged(), [], what);
}
// Something else in the storage: no tag, and the list is kept again.
await page.evaluate(() => localStorage.setItem('shown', '{"a":1}'));
await reload();
assert.deepEqual([await tagged(), await page.evaluate(() => JSON.parse(localStorage.getItem('shown')).includes('never seen'))], [[], true]);
// Storage blocked: the section without tags, also on the second visit, and the store works.
page = await openLanded((context) => context.addInitScript(() => Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } })));
for (let i = 0; i < 2; i++) {
  assert.deepEqual([(await strip()).length, await tagged(), await page.locator('.row').count()], [5, [], FIRST.length]);
  if (!i) await reload();
}

// The joke goes with the newest day.
stockNow = withDays({ 'Test Box 3': tampa(2) });
page = await openLanded();
assert.deepEqual([(await strip()).length, await page.locator('#joke').innerText()], [1, jokeOf(tampa(2))]);
// The day is the one in Tampa: at 9:30 PM there it is tomorrow in UTC.
stockNow = withDays({ 'Test Box 3': '2026-12-12', 'Test Box 5': '2026-12-11', 'Test Box 7': '2026-12-20', 'Test Box 20': '2026-12-19' });
page = await openLanded((context) => context.clock.setFixedTime(new Date('2026-12-20T02:30:00Z')));
assert.deepEqual(await page.locator('#strip .what').allInnerTexts(), ['Test Box 20', 'Test Box 3'], 'the last 7 days in Tampa');
// Phones: the strip scrolls by itself, the page does not get wider.
stockNow = full;
for (const width of [390, 320]) {
  page = await openLanded(undefined, { viewport: { width, height: 568 } });
  assert.deepEqual(await page.evaluate(() => { const p = document.querySelector('#page'), s = document.querySelector('#strip'); return [document.documentElement.scrollWidth - innerWidth, p.scrollWidth - p.clientWidth, s.scrollWidth > s.clientWidth]; }), [0, 0, true], width + ' px');
}
console.log('just landed: ' + wantStrip.join(' | '));

// ---- run 14: "What are you out of?": from the button under the list to the owner's two mails; hidden without its list ----
const OUT = { 1: 'Test Box 1', 2: 'Test Box sold out', ...Object.fromEntries(Array.from({ length: 24 }, (_, k) => [100 + k, `Gone Box ${String.fromCharCode(88 - k)}`])), 200: 'Gone Collection With A Very Long Name That Has To Break (Store Exclusive) [Somebody]', 201: 'Gone <b>Tin</b>' };
const wanted = await startDev({ root: copyProject('wanted', 1, FIXED, OUT) });
const later = structuredClone(FIXED);
later.portfolios[1].items.push({ productId: '200', ...product(OUT[200], 2, 20, 20) });
const nextDay = await startDev({ root: copyProject('wanted-next', 1, later, OUT), persist: wanted.persist });
const sideways = (page) => page.evaluate(() => [document.documentElement.scrollWidth - innerWidth, document.getElementById('page').scrollWidth - document.getElementById('page').clientWidth, document.getElementById('past').scrollWidth - document.getElementById('past').clientWidth].map((n) => Math.max(0, n)));
// The whole section in one picture: in a window taller than it, then back.
const picture = async (page, state) => {
  const { width, height } = page.viewportSize();
  await page.setViewportSize({ width, height: 1400 });
  await page.locator('#wanted').screenshot({ path: join(SHOTS, `wanted-${width}-${state}.png`) });
  await page.setViewportSize({ width, height });
};
for (const [n, [width, height]] of [[390, 844], [320, 640], [1280, 900]].entries()) {
  mails.length = 0; posts.length = 0;
  page = await open({ base: wanted.base, viewport: { width, height }, extraHTTPHeaders: { 'CF-Connecting-IP': '198.18.14.' + (n + 1) } });
  await page.locator('#wanted').waitFor({ state: 'visible' });
  await pick(page, 1, 1); // an order in progress
  await page.locator('#form [name=name]').fill('Mary');
  const bar = await barText(page), entries = await page.evaluate(() => history.length);
  const ask = page.getByRole('button', { name: "Not here? Tell us what you're out of" });
  await ask.click();
  assert.deepEqual(await page.evaluate(() => [document.activeElement.id, Math.abs(document.getElementById('wanted').getBoundingClientRect().top - 8) <= 1, location.hash, history.length]), ['wanted-h', true, '', entries]); // 8: the page's scroll-padding; 1 px for rounding
  const intro = (await page.locator('#wanted .wrap > div').first().innerText()).replace(/\s+/g, ' ');
  assert.equal(intro, "What are you out of? Tell us what your distributor didn't send. We'll try not to be smug. Pick a product, and if it shows up on this page in the next 180 days, Rahim gets told you asked. Write one, and Rahim reads it himself. This is not an order, and nothing is set aside for you. No emails either: this form doesn't even ask for one.");
  assert.deepEqual(await page.locator('#wish label').filter({ visible: true }).evaluateAll((all) => all.filter((l) => !l.closest('.hp, #past')).map((l) => l.innerText.trim())), ['Not on that list? Write it here', 'Which store?', 'Phone number']);
  assert.ok(!/calls? |texts? you|call or text/i.test(intro), 'a promise to call');
  assert.deepEqual(await sideways(page), [0, 0, 0]);
  await picture(page, 'closed');

  // The list: closed at first, only what is not in stock, by name; nothing of a name is read as HTML.
  const box = page.getByRole('checkbox', { name: 'Gone Box B', exact: true }), summary = page.locator('#wish summary');
  assert.equal(await box.isVisible(), false);
  await summary.focus(); await page.keyboard.press('Enter');
  const names = await page.locator('#past label').allInnerTexts();
  assert.deepEqual(names, Object.values(OUT).filter((x) => x !== 'Test Box 1').sort((a, b) => a.localeCompare(b)));
  assert.equal(await page.locator('#past b').count(), 0);
  assert.deepEqual(await page.locator('#past').evaluate((e) => [e.clientHeight <= 320, e.scrollHeight > e.clientHeight, Math.min(...[...e.children].map((l) => l.getBoundingClientRect().height)) >= 44]), [true, true, true]);
  assert.ok((await summary.boundingBox()).height >= 48);

  // Refused on the page: nothing asked, then each field, with the keyboard of a phone open. Nothing is sent.
  const go = page.getByRole('button', { name: 'Put us on the list' }), err = page.locator('#wish-err');
  await go.click();
  assert.equal(await err.innerText(), 'Pick a product, or write what you are out of.');
  await box.check();
  await page.getByRole('checkbox', { name: OUT[200], exact: true }).check();
  assert.deepEqual([await err.isVisible(), (await summary.innerText()).trim()], [false, 'Pick from what we have had before (2 picked)']);
  await picture(page, 'open');
  assert.deepEqual(await sideways(page), [0, 0, 0]);
  for (const [key, value, words, right] of [['store', '', 'Please enter your store name.', 'Card Co.'], ['store', 'www.cards.test', 'Please write it without https:// or www., like this: PokeShop.com.', 'Card Co.'],
    ['phone', '', 'Please enter your phone number with area code.', '(555) 010-0199'], ['phone', '010-0199', 'Please enter the whole number with area code, at least 10 digits. This one has 7.', '(555) 010-0199']]) {
    const field = page.locator(`#wish [name=${key}]`);
    await field.fill(value);
    await go.click();
    assert.deepEqual([await err.innerText(), await field.evaluate((e) => [e === document.activeElement, e.getAttribute('aria-invalid'), e.getAttribute('aria-describedby'), e.closest('label').nextElementSibling.id])], [words, [true, 'true', 'wish-err', 'wish-err']]);
    await page.setViewportSize({ width, height: 400 });
    await page.waitForFunction((k) => {
      const l = document.querySelector(`#wish [name=${k}]`).closest('label');
      return innerHeight === 400 && l.getBoundingClientRect().top >= 0 && l.nextElementSibling.getBoundingClientRect().bottom <= document.getElementById('bar').getBoundingClientRect().top;
    }, key, { timeout: 5000 }).catch(() => assert.fail(key + ' of the wish: not in view with the keyboard open'));
    await page.setViewportSize({ width, height });
    await field.fill(right);
    assert.deepEqual([await err.isVisible(), await field.getAttribute('aria-invalid')], [false, null]);
  }
  assert.deepEqual([posts.length, await page.locator('#form [aria-invalid]').count(), await page.locator('#err').isVisible()], [0, 0, false]);

  // Refused by the function: its reason, and everything typed stays.
  await page.route('**/api/order', (route) => route.fulfill({ status: 429, json: { ok: false, error: 'Too many wishes today. Please try again tomorrow.' } }), { times: 1 });
  await go.click();
  await err.waitFor({ state: 'visible' });
  assert.equal(await err.innerText(), 'This was not sent. Too many wishes today. Please try again tomorrow. Or call Rahim at (650) 484-6374.');
  await page.route('**/api/order', (route) => route.abort(), { times: 1 });
  await go.click();
  await page.waitForFunction(() => /connection/.test(document.getElementById('wish-err').textContent));
  assert.equal(await err.innerText(), 'This was not sent. Check your connection and send it again. Or call Rahim at (650) 484-6374.');
  assert.deepEqual([await page.locator('#past :checked').count(), await page.locator('#wish [name=store]').inputValue(), await go.isEnabled()], [2, 'Card Co.', true]);

  // Sent, to the real function.
  if (n !== 1) await page.locator('#wish [name=words]').fill('Any sealed <i>Evolving Skies</i>');
  await go.click();
  await page.locator('#wish-done').waitFor({ state: 'visible' });
  // textContent: WebKit's innerText leaves out the space before a phone link.
  const done = await page.locator('#wish-done').locator('h3, p, li').filter({ visible: true }).evaluateAll((all) => all.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
  assert.deepEqual(done, ['Sent to Rahim.', 'If one of these shows up on this page in the next 180 days, he gets told you asked:', 'Gone Box B', OUT[200],
    ...(n !== 1 ? ['What you wrote, he reads himself. Only picks are watched for.'] : []), 'Want off the list? Call Rahim at (650) 484-6374.']);
  assert.deepEqual([await page.locator('#wish').isVisible(), await page.evaluate(() => document.activeElement.id), await sideways(page)], [false, 'wish-done-h', [0, 0, 0]]);
  await picture(page, 'sent');
  assert.deepEqual([mails.length, mails[0].to, mails[0].headers.subject], [1, [OWNER], 'Out of something: Card Co.']);
  assert.ok(mails[0].body.includes(`\nPicked:\n- Gone Box B\n- ${OUT[200]}\n`) && mails[0].body.includes('\n> Any sealed <i>Evolving Skies</i>\n') === (n !== 1), mails[0].body);
  // The order in progress is as it was, and Back after Review order leads back to the products.
  assert.deepEqual([await barText(page), await page.locator('#form [name=name]').inputValue()], [bar, 'Mary']);
  await page.locator('.row').nth(3).scrollIntoViewIfNeeded();
  const at = () => page.evaluate(() => Math.round(document.getElementById('page').scrollTop)), was = await at();
  await page.getByRole('link', { name: 'Review order' }).click();
  await page.waitForFunction(() => location.hash === '#order' && Math.abs(document.getElementById('order').getBoundingClientRect().top) < 10);
  await page.goBack();
  await page.waitForFunction(() => location.hash === '');
  await page.waitForFunction((y) => Math.abs(document.getElementById('page').scrollTop - y) < 2, was, { timeout: 5000 }).catch(async () => assert.fail(`Back after Review order: at ${await at()}, not ${was}`));
  await page.context().close();
  console.log(`wish at ${width} px: ${done.join(' | ')}`);
}
// The next day one of the picks is in stock: one mail to the owner with the three stores, and the page no longer offers it.
mails.length = 0;
const told = () => fetch(nextDay.base + '/api/order', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: nextDay.base }, body: '{"wanted":"check"}' }).then((r) => r.json());
assert.deepEqual([await told(), await told()], Array(2).fill({ ok: true, asOf: FIXED.asOf }));
assert.deepEqual([mails.length, mails[0].headers.subject, mails[0].body.match(/^- Card Co\., \(555\) 010-0199, asked /gm).length], [1, 'In stock and wanted: ' + OUT[200], 3]);
page = await open({ base: nextDay.base });
await page.locator('#wanted').waitFor({ state: 'visible' });
assert.equal(await page.locator('#past label').filter({ hasText: OUT[200] }).count(), 0);
await page.context().close();
// No list (gone, a page in its place, or not the right kind), or no stock file: no section and no button, and the store works as before.
const noWish = async (page) => assert.deepEqual([await page.locator('#wanted').isVisible(), await page.locator('#ask').isVisible(), /out of/i.test(await page.locator('#page').innerText())], [false, false, false]);
for (const answer of [{ status: 404, body: 'no' }, { status: 200, contentType: 'text/html', body: '<!doctype html>' }, { status: 200, json: null }, { status: 200, json: { 1: 2, 2: 3 } }, null]) {
  page = await open({ base: wanted.base, before: (c) => c.route('**/products.json', (r) => (answer ? r.fulfill(answer) : r.abort())) });
  await pick(page, 1, 1);
  await noWish(page);
  await page.context().close();
}
page = await open({ base: wanted.base, wait: '.failed', before: (c) => c.route('**/snapshot.json', (r) => r.abort()) });
await noWish(page);
await page.context().close();
console.log('wish: no section and no button without products.json or without the stock file');
wanted.stop(); nextDay.stop();

// ---- run 13: the real site/snapshot.json, as the daily job last wrote it: the page loads it and shows each list in stock, with no page error ----
const REAL = JSON.parse(readFileSync(join(ROOT, 'site', 'snapshot.json'), 'utf8'));
const norm = (s) => String(s).trim().toLowerCase(); // how the page matches a list name
const realLists = ['Pops min 80%', 'Pops min 85%'].map((name) => inStock(REAL.portfolios.find((p) => norm(p.name) === norm(name)) || { items: [] })).filter((items) => items.length);
page = await open({ wait: '.row, #panel > p:not(#status), #status.failed', before: (context) => context.route('**/snapshot.json', (route) => route.fulfill({ path: join(ROOT, 'site', 'snapshot.json') })) });
assert.equal(await page.locator('#status.failed').count(), 0, 'the page did not load the real site/snapshot.json');
assert.equal(await page.getByRole('tab').count(), realLists.length);
for (const [k, items] of realLists.entries()) {
  if (k) await page.getByRole('tab').nth(k).click();
  assert.deepEqual(await page.locator('.row .name').allTextContents(), items.map((i) => String(i.name).trim()));
  assert.deepEqual(await page.locator('.row .stock').allTextContents(), items.map((i) => i.qty + ' in stock'));
}
console.log(`real site/snapshot.json: products on each tab, as in the file: ${realLists.map((items) => items.length).join(', ') || 'none'}`);

assert.deepEqual([...aborted].filter((host) => host !== 'public.getcollectr.com'), [], 'the page asks another host for more than product images');
console.log('\nrequests to other hosts, all aborted: ' + ([...aborted].join(', ') || 'none'));
console.log('screenshots: ' + (process.env.E2E_SHOTS ? join(SHOTS, 'e2e-thanks.png') + ', ' + join(SHOTS, 'e2e-error.png') : 'not kept (set E2E_SHOTS to a folder to keep them)'));
await browser.close();
await stopAll();
console.log('e2e: all checks passed');
process.exit(0);
