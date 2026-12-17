// node test/e2e.mjs : the page and the function together under `wrangler pages dev`, in a headless browser at 390 px.
// Everything stays on 127.0.0.1: the browser's requests to any other host (fonts, product images) are aborted and
// mail goes to the local TLS catcher. Playwright is not a dependency of this project: it is loaded from this
// project if installed, else from PLAYWRIGHT_FROM (default /home/dev/qa/).
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { FROM, OWNER, ROOT, mails, startDev, stopAll } from './helpers.mjs';

let chromium;
for (const from of [join(ROOT, 'package.json'), process.env.PLAYWRIGHT_FROM || '/home/dev/qa/']) {
  try { ({ chromium } = createRequire(from)('playwright')); break; } catch {}
}
if (!chromium) { console.error('e2e: Playwright not found. Set PLAYWRIGHT_FROM to a folder that has it installed.'); process.exit(1); }
const SHOTS = process.env.E2E_SHOTS || join(ROOT, 'test', '.tmp'); // stopAll() removes test/.tmp; set E2E_SHOTS to keep the screenshots
mkdirSync(SHOTS, { recursive: true });

const dev = await startDev();
const browser = await chromium.launch();
const aborted = new Set();
const posts = [];
async function open() {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.hostname === '127.0.0.1') return route.continue();
    aborted.add(u.hostname);
    return route.abort();
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => { throw e; });
  page.on('response', async (r) => { if (new URL(r.url()).pathname === '/api/order') posts.push({ method: r.request().method(), status: r.status(), answer: await r.text() }); });
  await page.goto(dev.base + '/', { waitUntil: 'load' });
  await page.locator('.row').first().waitFor();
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

// ---- run 1: a full order ----
const NOTE = 'Text me first please. E2ENOTE';
let page = await open();
console.log(`page: ${dev.base}/ at 390 x 844, title "${await page.title()}", rows on the first tab ${await page.locator('.row').count()}`);
const picks = [await pick(page, 1, 2), await pick(page, 2, 1)];
await page.getByRole('tab').nth(1).click();
picks.push(await pick(page, 0, 1));
await fill(page, { name: 'J&J Cards (Mary)', phone: '(555) 010-0142', email: 'mary@buyers.test', note: NOTE });
await page.locator('#go').click();
await page.locator('#thanks').waitFor({ state: 'visible' });
const thanks = await page.locator('#thanks').innerText();
await page.screenshot({ path: join(SHOTS, 'e2e-thanks.png'), fullPage: true });
assert.ok(thanks.includes('Order sent') && thanks.includes('Thank you, J&J Cards (Mary).') && thanks.includes('A confirmation is on its way to mary@buyers.test.'), thanks);
assert.deepEqual(posts, [{ method: 'POST', status: 200, answer: '{"ok":true}' }]);
assert.equal(mails.length, 2);
const [toOwner, toBuyer] = mails;
assert.deepEqual([toOwner.from, toOwner.to, toBuyer.from, toBuyer.to], [FROM, [OWNER], FROM, ['mary@buyers.test']]);
assert.deepEqual([toOwner.headers.subject, toOwner.headers['reply-to'], toBuyer.headers['reply-to']], ['Pokemon order: J&J Cards (Mary)', 'mary@buyers.test', FROM]);
console.log('picked on the page (name, tab, quantity, price shown on the page):');
for (const p of picks) {
  const line = `- [${p.tab}] ${p.name} x ${p.qty}: ${p.each} each = ${usd(cents(p.each) * p.qty)}`;
  console.log('  ' + line);
  assert.ok(toOwner.body.includes(line) && toBuyer.body.includes(line), 'both mails must hold the page price: ' + line);
}
const total = 'Total: ' + usd(picks.reduce((s, p) => s + cents(p.each) * p.qty, 0));
assert.ok(toOwner.body.includes(total) && toBuyer.body.includes(total), total);
assert.ok(toOwner.body.includes('Note: ' + NOTE) && !toBuyer.raw.includes('E2ENOTE'));
assert.ok(toBuyer.body.includes('Delivery and payment are in person.') && toBuyer.body.includes('Rahim will call you from (650) 484-6374 to confirm before delivery.'));
console.log(`prices: the ${picks.length} lines and "${total}" in both mails equal the prices shown on the page`);
console.log('thank-you screen: ' + thanks.split('\n').filter(Boolean).slice(0, 3).join(' | '));
for (const m of mails) {
  const heads = ['from', 'to', 'reply-to', 'subject', 'auto-submitted'].filter((h) => m.headers[h]).map((h) => `${h}: ${m.headers[h]}`).join('\n');
  console.log(`\n===== mail: envelope from ${m.from} to ${m.to.join(', ')} =====\n${heads}\npart: ${m.partType} (parts: ${m.parts})\n\n${m.body}`);
}

// ---- run 2: a name the page lets through and the function refuses: the page shows the function's words ----
mails.length = 0; posts.length = 0;
page = await open();
await pick(page, 0, 1);
await fill(page, { name: '(&)', phone: '555 010 0142' });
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
assert.match(local, /^Name: /);
assert.equal(posts.length, 0);
assert.equal(mails.length, 0);
console.log(`bad name "visit evil.com": requests sent ${posts.length}, page error line: ${local}`);

// ---- run 4: a quantity changed while the order is being sent: the sent screen shows what was posted, not the new pick ----
mails.length = 0; posts.length = 0;
page = await open();
const n = await page.locator('.row input').evaluateAll((all) => all.findIndex((i) => Number(i.max) > 1)); // the first product with 2 or more in stock
assert.ok(n >= 0, 'no product on the first tab has 2 or more in stock');
await pick(page, n, 1);
await fill(page, { name: 'J&J Cards', phone: '555 010 0142' });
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
assert.deepEqual(await page.locator('#thanks-cart .q').allInnerTexts(), [`× ${items[0].qty}\n${paid}`]);
const sentTotal = (await page.locator('#thanks-cart .total').innerText()).split('\n')[0];
assert.equal(sentTotal, 'Total if you keep everything: ' + paid);
assert.equal(mails.length, 1); // no buyer email given: the owner's mail only
assert.ok(mails[0].body.includes(`${changed.name} x ${items[0].qty}: ${changed.each} each = ${paid}`), mails[0].body);
console.log(`\nquantity changed to ${changed.qty} while sending: posted ${items[0].qty}, sent screen x ${items[0].qty}, "${sentTotal}"`);

console.log('\nrequests to other hosts, all aborted: ' + ([...aborted].join(', ') || 'none'));
console.log('screenshots: ' + (process.env.E2E_SHOTS ? join(SHOTS, 'e2e-thanks.png') + ', ' + join(SHOTS, 'e2e-error.png') : 'not kept (set E2E_SHOTS to a folder to keep them)'));
await browser.close();
await stopAll();
console.log('e2e: all checks passed');
process.exit(0);
