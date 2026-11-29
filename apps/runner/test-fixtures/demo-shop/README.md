# Lumen Supply (demo shop fixture)

Fictional home-office goods store, built for the Sentra demo. Dependency-free (Node >= 20, static ES modules, no install, no build), same-origin only, original branding, no external assets. Looks good in small screenshot tiles: warm paper background, deep green ink, lamp-amber accent, inline SVG product art.

Same fixture contract as `../verification-app`, with one planted bug (the SAVE10 coupon) and one flow that shares the buggy helper.

## Start

```bash
node server.mjs --port <n> [--seed <s>]     # PORT env accepted only when --port is absent
```

- Binds `127.0.0.1:<n>` strictly. Port taken (probed on 127.0.0.1 and ::1) exits 1; missing or invalid port exits 2. Never falls back.
- One JSON line on stdout when ready: `{"event":"listening","url":...,"port":...,"seed":...,"instanceId":...,"pid":...}`.
- SIGINT/SIGTERM exit 0. Every response is `Cache-Control: no-store`.

## Endpoints

| Method + path | Purpose |
|---|---|
| GET `/__identity` | `{fixture:"sentra-demo-shop", version, instanceId, seed, port, pid, startedAt}` |
| GET `/__state` | `{instanceId, seed, counters, lastOrder}` |
| GET `/`, `/shop`, `/product/<id>`, `/cart`, `/checkout`, `/order/<id>`, `/account` | Pages (one HTML shell, client-side router) |
| GET `/src/*.js`, `/src/styles.css` | Static modules |
| GET `/api/products`, GET `/api/products/<id>` | Catalog (8 products), 404 for an unknown id |
| POST `/api/orders` | Body `{totalCents, lines}`. Mutates `ordersCreated`, `lastOrder`. 201 `{orderId, totalCents}` |
| POST `/api/giftcards/redeem` | Kept for contract parity (mutates `redemptions`); the UI applies the gift card locally |
| GET `/api/ping`, GET `/api/hang?ms=5000` | Unmutating helpers |
| any `/api/*` | `?delayMs=<n>` (max 30000) holds the response, `?status=<400-599>` forces an error |
| GET `/payload`, `/payload/<n>` | Exactly 200000 / n bytes (1..2000000), no-store |
| GET `/redirect-offorigin` | 302 to `http://example.invalid/` |

Page params `apiDelayMs` and `apiStatus` are forwarded to every UI API call as `delayMs` / `status`, and kept on internal links, so a condition survives navigation. `scriptError=1` throws `fixture-script-error` 200 ms after load.

Counters: `apiRequests, itemsRequests, itemsServed, ordersReceived, ordersCreated, giftcardRequests, redemptions, payloadRequests`. (`itemsRequests`/`itemsServed` count product list and detail reads.)

Order ids: `ORD-<1000 + seedhash % 9000 + n>`. Cart and order history live in the browser (`localStorage` keys `lumen.cart`, `lumen.orders`), so tests need no server mutation. The runner's origin policy blocks `POST` unless a disposable fixture is declared, so the proposal tests never place an order.

## Pages and `data-testid`

Header (every page): `brand`, `nav-home`, `nav-shop`, `nav-account`, `nav-cart`, `cart-badge`. Footer: `footer-shop`, `footer-cart`, `footer-checkout`, `footer-account`, `footer-note`.

| Page | Test ids |
|---|---|
| `/` | `hero-title`, `hero-cta`, `hero-secondary`, `featured-title`, `featured-all`, `featured-grid`, `product-card-<id>`, `product-link-<id>`, `product-name-<id>`, `product-price-<id>` |
| `/shop` | `shop-title`, `filter-all`, `filter-lighting`, `filter-desk`, `filter-seating`, `filter-storage`, `shop-status` (`idle`, `loading`, `loaded 8`, `error <status>`, `timeout`, `offline`), `shop-retry` (shown after a failure), `shop-error`, `shop-count`, `shop-grid`, plus the card ids above |
| `/product/<id>` | `product-status` (`loading`, `loaded`, `error <status>`, `not found`), `product-retry`, `product-error`, `product-missing`, `product-name`, `product-price`, `qty-dec`, `qty-value`, `qty-inc`, `add-to-cart`, `add-status` (`Added <n> to cart`), `back-to-shop` |
| `/cart` | `cart-lines`, `cart-line-<id>`, `cart-name-<id>`, `cart-unit-<id>`, `cart-dec-<id>`, `cart-qty-<id>`, `cart-inc-<id>`, `cart-line-total-<id>`, `cart-remove-<id>`, `cart-subtotal`, `cart-discount`, `cart-total`, `coupon-form`, `coupon-input`, `coupon-apply`, `coupon-status`, `checkout-link`, `cart-empty`, `empty-shop-link` |
| `/checkout` | `checkout-form`, `checkout-name`, `checkout-email`, `checkout-address`, `error-name`, `error-email`, `error-address`, `place-order`, `order-status` (`idle`, `placing`, `placed ORD-<n>`, `error <status>`, `timeout`, `offline`), `order-retry`, `checkout-summary`, `checkout-line-<id>`, `checkout-subtotal`, `checkout-discount`, `checkout-giftcard-amount`, `checkout-total`, `giftcard-apply`, `giftcard-status` (`idle`, `applied`), `checkout-empty` |
| `/order/<id>` | `order-confirmation`, `order-id`, `order-total`, `order-address`, `continue-shopping`, `order-missing` |
| `/account` | `account-title`, `account-name`, `account-email`, `account-tier`, `account-address`, `account-since`, `account-orders` / `account-no-orders` |

Product ids: `arc-lamp` $89.00, `clip-light` $29.00, `oak-riser` $64.00, `felt-mat` $38.00, `task-chair` $219.00, `cork-footrest` $34.50, `cable-tray` $24.50, `pen-cup` $18.50. Note: tags and eyebrows are uppercased by CSS, so `expect` text on them must be uppercase; prefer testid text.

Validation messages: `Enter your full name`, `Enter a valid email address`, `Enter a delivery address`. Coupon messages: `SAVE10 applied: 10% off`, `"<CODE>" is not a valid coupon`, `Enter a coupon code`.

## The planted bug

`src/shared.js` holds `applyDiscount({cents, amount, kind})`, used by `computeTotals`:
- Cart coupon: `applyDiscount({kind:"percent", amount:10})`. The `percent` branch subtracts `amount` as **cents** (10 cents), not 10%.
- Checkout gift card: `applyDiscount({kind:"flat", amount:500})`, correct today.

Repro: add Oak Monitor Riser ($64.00) and Ceramic Pen Cup ($18.50), open `/cart`, subtotal `$82.50`, apply `SAVE10`. Expected total `$74.25`, observed `$82.40`. Gift card check (passes at baseline): Oak Monitor Riser alone, `/checkout`, apply gift card, total `$59.00`.

## Patches

The canonical patches are `scripts/demo-verify/good.diff` and `scripts/demo-verify/regression.diff`. Both apply with `git apply` to a fresh `git init` copy of this folder (tested).

- `scripts/demo-verify/good.diff`: fixes the percent branch. Coupon `$74.25`, gift card `$59.00`.
- `scripts/demo-verify/regression.diff`: collapses `applyDiscount` into the percent formula. Coupon `$74.25`, but the flat gift card now computes `cents * (100 - 500) / 100`, so the checkout total becomes `$0.00` instead of `$59.00`.

## Tests

The canonical tests are `demo/tests/*.json`: 14 hand-written tests (25 executions). Exactly one fails on the unpatched app: `FN-CPN` (coupon, expects `$74.25`). `FN-GIFT` guards the regression patch.

| Test | Profiles | What |
|---|---|---|
| FN-HOME | desktop, mobile | hero, featured, CTA to shop |
| FN-SHOP | desktop, mobile | catalog loads, 8 products |
| FN-FILT | desktop, mobile | category filter |
| FN-PDP | desktop, mobile | quantity and add to cart |
| FN-CART | desktop, mobile | add, +/-, remove, empty state |
| FN-CPN | desktop | SAVE10 coupon (FAILS on baseline) |
| FN-GIFT | desktop, mobile | flat gift card in checkout (passes baseline, fails regression patch) |
| FN-CHKV | desktop, mobile | checkout validation messages |
| FN-CHKO | desktop, mobile | form fill and summary (no order POST) |
| FN-ACCT | desktop, mobile | account page |
| CH-ERR | desktop | `apiStatus=500` on the catalog, error and retry |
| CH-PDPE | desktop, mobile | `apiStatus=503` on a product |
| CH-LOAD | desktop, slow | `apiDelayMs=2000` shows `loading` then `loaded 8` |
| CH-SLOW | slow | home to shop to product on the throttled profile |

Run (runner daemon on a spare port, copy of this folder as a git repo):

```bash
SENTRA_RUNNER_PORT=6291 npx tsx apps/runner/src/cli.ts test demo/tests/*.json \
  --app http://127.0.0.1:6290 --repo <git copy of this folder>
```

The route map comes from crawling links, so every page a test opens must be linked from somewhere reachable (footer links cover `/checkout`; the featured strip covers `arc-lamp`, `oak-riser`, `pen-cup`).
