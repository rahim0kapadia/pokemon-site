// node test/price.test.mjs : the price functions and the allow-list, taken from site/index.html itself.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
const src = html.slice(html.indexOf('const PORTFOLIOS'), html.indexOf('let portfolios'));
const { PORTFOLIOS, SHOW_PRICE, ORDER_ENDPOINT, averageOf, priceOf, money } = new Function(src + '; return { PORTFOLIOS, SHOW_PRICE, ORDER_ENDPOINT, averageOf, priceOf, money };')();

const rate = (label) => PORTFOLIOS.find((p) => p.label === label).rate;
const avg = averageOf(122.07, 119.19);
assert.strictEqual(money(avg), '$120.63');
assert.strictEqual(priceOf(avg, rate('80%')), 96.5);            // 120.63 x 0.80 = 96.504
assert.strictEqual(priceOf(avg, rate('85%')), 102.54);          // 120.63 x 0.85 = 102.5355
// 30th Celebration Mini Tin [Espeon]: mean 24.135 is the float 24.134999999999998; shown half-up as $24.14, price from the unrounded mean
assert.strictEqual(money(averageOf(24.15, 24.12)), '$24.14');
assert.strictEqual(priceOf(averageOf(24.15, 24.12), rate('80%')), 19.31); // 24.135 x 0.80 = 19.308
assert.strictEqual(money(priceOf(averageOf(24.15, 24.12), rate('80%'))), '$19.31');
assert.strictEqual(money(1.005), '$1.01');
assert.strictEqual(priceOf(averageOf(10.01, 10.02), 0.8), 8.01);// from the unrounded average 10.015 (8.012), not from 10.02 (8.016 -> 8.02)
assert.strictEqual(averageOf(122.07, null), 122.07);            // TCGplayer missing: Collectr alone
assert.strictEqual(priceOf(averageOf(122.07, null), 0.8), 97.66);
assert.strictEqual(averageOf(122.07, undefined), 122.07);
assert.strictEqual(averageOf(null, null), null);                // both missing: no average, no price
assert.strictEqual(priceOf(averageOf(null, null), 0.8), null);
assert.strictEqual(averageOf(null, 119.19), null);              // no Collectr market: a dash
assert.strictEqual(averageOf('122.07', NaN), null);             // text is not a number
assert.strictEqual(money(null), '—');
assert.deepStrictEqual(PORTFOLIOS.map((p) => [p.name, p.label, p.rate]), [['Pops min 80%', '80%', 0.8], ['Pops min 85%', '85%', 0.85]]);
assert.strictEqual(SHOW_PRICE, true);
assert.strictEqual(ORDER_ENDPOINT, '/api/order');
console.log('price.test.mjs: all assertions passed (average ' + money(avg) + ', 80% ' + money(priceOf(avg, 0.8)) + ', 85% ' + money(priceOf(avg, 0.85)) + ')');
