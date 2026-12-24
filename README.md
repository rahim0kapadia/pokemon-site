# pokemon-store

The order page for Pokemon products and its order-mail function, as one Cloudflare Pages project.

- `site/index.html`: the page, edited by hand here (it is the source; its `ORDER_ENDPOINT` is `/api/order`). `site/snapshot.json`: products, stock and market prices. The page fetches it and the function imports it, so one deploy serves both from the same file. The daily job writes `landed` on each product, the Tampa day it was in stock for the first time ever (`YYYY-MM-DD`) or null, and the page shows the last 7 days under "Just landed".
- `site/fonts/`: the three fonts of the page (Yellowtail, League Gothic, Jost), cut down to Latin characters, each with its licence file.
- `functions/api/order.js`: `POST /api/order`. Checks the order against the snapshot, computes the prices itself, refuses an order under the minimum (`MINIMUM`, in whole dollars, the same in the page; while the whole stock is worth less, an order of the whole stock passes), takes the ordered units off the site (table `taken`, see "An order takes its units off the site" below), mails the order to the owner and, when the buyer gave an email, a plain-text confirmation to the buyer; both mails carry the order as `order-<number>.csv`. Mail goes out by SMTP with TLS from the first byte. `GET /api/order` answers how many of each row with ordered units are left; the page puts that over the stock file.
- `site/products.json`: number and name of every product ever published. The page offers those that are not in stock now under "What are you out of?", and the function takes no other number. The daily job adds the products of each publish; a test fails when a product of `site/snapshot.json` is not in it. Without this file the page shows no such form.
- `schema.sql`: the D1 tables: `hits` behind the limits (5 orders per IP per hour, 3 per buyer email per day, 100 per day in total; wishes are counted apart, 3 per IP per hour and 30 per day), `wanted` with the wishes (below), and `taken` with the units that orders took off the site.
- `wrangler.toml`: project name, the published folder, the D1 binding. No secret.
- `scripts/refresh-snapshot.mjs`: copies a new snapshot to `site/snapshot.json` (`node scripts/refresh-snapshot.mjs [snapshot.json]`). The source is the argument, else `SNAPSHOT_FROM`, else `/home/dev/scratch/pokemon-site-1213/collectr/snapshot.json`; it fails, leaving `site/snapshot.json` as it was, if that file is missing, is not valid JSON, has no `portfolios` list, has 0 product rows, has a row that is not a product (each portfolio needs a `name` and an `items` list; each item a `name`, a whole `qty` of 0 or more, `market` a number above 0, and `tcg` a number of 0 or more or null) or has neither of the two lists the page shows (`Pops min 80%`, `Pops min 85%`); the message names the first fault. A price refresh is: run it, test, deploy. The tests read only `site/snapshot.json`.

## What are you out of?

A store leaves its name, a phone number and the products it wants, or its own words. `POST /api/order` with `{"wanted": {"store", "phone", "picks", "words"}}` stores that as a wish in `wanted` and mails it to the owner. Nothing is ever sent to the store.

`POST /api/order` with `{"wanted": "check"}` mails the owner the wishes whose product is in stock now and that were not told yet, in one mail, and marks them. The daily job sends it after each publish. It answers `{"ok":true,"asOf":...}` when no such wish is left, and no name, number or count, so anyone may send it. A check whose mail failed is repeated by a later one, after 10 minutes at the earliest, or after 15 seconds when there was no connection or the login was refused. The same alert can then come twice, and one is missed when its mail fails and the product is gone before the next check. After a deploy of a stock file by hand, send it by hand:

```
curl -sS -X POST -H 'Content-Type: application/json' -H "Origin: $STORE" -d '{"wanted":"check"}' "$STORE/api/order"   # STORE: the site's address, without a slash at the end
```

A wish is kept for 180 days, or 30 days after its alert; each check deletes what is older. Own words never raise an alert: the owner reads them once, in the first mail.

To find and delete a wish (its number is in both mails; all its products go with it):

```
npx wrangler d1 execute pokemon-store-rate --remote --command "SELECT wish, store, phone, product, words FROM wanted WHERE store LIKE '%Card Co%'"
npx wrangler d1 execute pokemon-store-rate --remote --command "DELETE FROM wanted WHERE wish = '3f9a21c4'"
```

To take the form off the site, first give the owner the open wishes, because no alert follows any more (`SELECT * FROM wanted WHERE told IS NULL`), then revert the commit that added it and deploy. The table can stay.

## Test

```
npm ci
npm test
```

`npm test` runs `test/price.test.mjs` (the page's price functions and allow-list, read from `site/index.html`), `test/refresh-snapshot.test.mjs` (the refresh script refuses an empty or broken snapshot and leaves its target unchanged; the target is a temp copy), `test/order.test.mjs` (the function under `wrangler pages dev` with a local D1 and a local SMTP catcher that speaks TLS with a certificate made for the run) and `test/e2e.mjs` (the page in a headless browser at 390 px, two orders, both mails of the first printed; the wish form also at 320 and 1280 px). No request leaves 127.0.0.1 and no real mail is sent. `openssl` must be on the path.

Requirements for the end-to-end test: Playwright, which is on purpose not a dependency here. `test/e2e.mjs` loads it from this project if installed, else from the folder in `PLAYWRIGHT_FROM` (default `/home/dev/qa/`). When it is not found, `npm test` prints `e2e: Playwright not found. Set PLAYWRIGHT_FROM to a folder that has it installed.` and exits non-zero: the browser run is never skipped as a pass.

## Settings (Pages project, production)

| Name | Kind | Holds |
|---|---|---|
| `SMTP_USER` | secret | the mailbox login |
| `SMTP_PASS` | secret | the mailbox password |
| `ORDER_TO` | secret | the address orders are mailed to |
| `SMTP_HOST` | optional | default `smtp.ionos.com` |
| `SMTP_PORT` | optional | default `465` (TLS from the start; there is no other mode) |

Until all three secrets are set the function answers `500 {"ok":false,"error":"Order mail is not set up"}` and sends nothing.

`SMTP_USER` and `ORDER_TO` are set from a checkout with wrangler; each command asks for the value, which is never on the command line or in a file here:

```
npx wrangler pages secret put SMTP_USER --project-name pokemon-store
npx wrangler pages secret put ORDER_TO --project-name pokemon-store
```

`SMTP_PASS` is set by the owner alone, in the Cloudflare dashboard, and by nobody else. In order:

1. Secret: dashboard > Workers & Pages (https://dash.cloudflare.com/?to=/:account/workers-and-pages) > the project `pokemon-store` > Settings > Variables and Secrets > Add. Environment: Production. Name `SMTP_PASS`, the value, select Encrypt, Save.
2. Custom domain, same visit: the project > Custom domains > Set up a custom domain > the site's domain > Continue.
3. The CNAME at the DNS provider: host `pokemon`, value the project's pages.dev subdomain.
4. A new deploy (`npx wrangler pages deploy --branch main` from a checkout of main). A secret takes effect only in a deployment made after it was set: "When setting secrets with Wrangler or in the Cloudflare dashboard, it needs to be done before a deployment that uses those secrets." (https://developers.cloudflare.com/pages/functions/bindings/)

## An order takes its units off the site

An order is refused when its units are not there any more; otherwise one row per line goes into `taken` before any mail, and the page (through `GET /api/order`) and every later order see that many fewer, at once. The order mail names the order (`Order: 3f9a21c4`). What can be ordered of a product is its stock in the file less the units on open orders, so units added in Collectr show at once. A row of `taken` ends in one of four ways:

- a published stock file has the product with its units gone: its stock is at or under what it was at the first open order, less all units on order. A product that is not in the file ends nothing: the order holds its units when the product is back;
- the refresh job says that it moved the units (`done`, below);
- a person releases the order (below);
- it is 60 days old. Deals close within days; this is only so that a forgotten order does not hold stock for ever. Units that are still in the list then can be ordered again.

The stock number alone cannot tell a move from another change of the same size:

- When as many units as are on order, or more, leave the list for another reason, at once or bit by bit (5 in stock, 2 on order, 2 sold elsewhere), that reads as the move: the site offers the 3 left, though 2 are owed. Release or move the order first.
- When units were added while an order was open (5 on order of 5, 3 added, the 5 moved, so 3 are left), or when one of two orders was moved, the site shows too few, never too many, until `done`.

To put an order's units back on the site, while they are still in the store list:

```
npx wrangler d1 execute pokemon-store-rate --remote --command "DELETE FROM taken WHERE ord = '3f9a21c4'"
```

The sheet (`order-<number>.csv`, the same file in both mails): store, order date, order number, the time of the prices, then per product the TCGplayer market price, the Collectr market price, their average, the percent, the price, the quantity and the line total, and a grand total. Of what the buyer typed it holds the store name only. Never a cost.

The refresh job reads the units taken and not moved yet with `POST /api/order` and the body `{"orders": "<key>"}`. The key is the Pages secret `ORDERS_KEY`, 32 characters or more (`npx wrangler pages secret put ORDERS_KEY --project-name pokemon-store`, then a new deploy); without it that request is answered 503 and everything else works.

With `{"orders": "<key>", "done": [{"ord": "3f9a21c4", "rowId": "<16 hex digits>"}]}`, 60 entries at most, it ends exactly those rows and answers `{"ok":true,"ended":1,"taken":[...the rows still open...]}`. One bad entry: 400, and nothing ends. From then on the order does not count against the stock at all, so send it only when a stock file that was read after the move is live; before that, the moved units would be on sale again. Sending it twice does no harm (`"ended":0`).

## Deploy

With `CLOUDFLARE_EMAIL`, `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID` in the environment of the command (never in a file of this repo):

```
npx wrangler pages project create pokemon-store --production-branch main   # once
npx wrangler d1 create pokemon-store-rate                                  # once; put its id in wrangler.toml
npx wrangler d1 execute pokemon-store-rate --remote --file schema.sql      # BEFORE the first deploy, and again when schema.sql has a new table; it can be run at any time
npx wrangler pages deploy --branch main                                    # every release, from a checkout of main
```

The real `database_id` must be in `wrangler.toml` and `schema.sql` must be applied before the first `wrangler pages deploy`. A function whose database is missing or has no table still mails every order to the owner, but applies no limit and sends no buyer confirmation. Without the table `wanted` alone, orders are as always and a wish is refused. Without the table `taken` alone, an order is mailed, takes no stock off the site, and its mail says so.
