# Backend contract

One server for the customer app, the vendor app, the shop ERP and the future dashboard. This file describes what the
code does today. The two apps keep their own contracts (`docs/API.md` in each app); where this server asks for something
different, it is listed under [What the apps still need to change](#what-the-apps-still-need-to-change).

## Rules for every call

- JSON in and out. Every address also works with `/v1` in front, so `API_BASE` may end in `/v1`.
- After sign-in send `Authorization: Bearer <token>`. A 401 means sign in again.
- Every 4xx answers `{ "message": "plain words" }`, ready to show to a person. 409 means something changed first, 429 means wait.
- Money is whole rupees. Times are milliseconds since 1970 (UTC). Days and months are Indian time. Lists come 24 at a time with a cursor (`next`), unless noted.
- **Every write can arrive twice.** Send an `idempotency-key` header (up to 128 characters) on orders, bookings, bids, reviews and all `POST /vendor/...` calls.
  A repeated key gets the first answer again. The same key with a different body is refused with 422. Keys are kept for 3 days.
- The customer never learns which shop serves them. A shop sees a first name and an area, never a customer's number.
- "Empty" below means a 200 with no body.

## Signing in

| Call | Body | Reply |
| --- | --- | --- |
| `POST /auth/otp` | `phone`, `app` (`customer` or `vendor`, default `customer`) | empty |
| `POST /auth/verify` | `phone`, `code`, `app` | Customer: `{ ok, token }`. Vendor: `{ token, shopId, st, shop }` |
| `POST /auth/staff` | `user` (phone), `code` | `{ token, shopId, st: "approved", staff, shop }` |
| `POST /auth/logout` | | empty |
| `POST /admin/login` | `username`, `password`, `otp` | `{ token, role }`, valid for one day |

- A code has 4 digits, lasts 5 minutes and stops after 5 wrong tries. One number gets 3 codes in ten minutes and 10 in a day.
- A team member asks for a code with `app: "vendor"`, then signs in with `/auth/staff`.
- Customer and shop sessions last 90 days. Shop `st` is `none`, `review`, `fix` or `approved`. A `suspended` or `closed` shop gets 403.
- Five wrong admin passwords lock that name for 15 minutes.

## Customer app

### Catalogue (no sign-in)

| Call | Reply |
| --- | --- |
| `GET /bootstrap` | The storefront, same shape as the app's `assets/seed/catalog.json`. Personal lists in it are always empty. Supports `if-none-match` |
| `GET /products?cat=&sub=&q=&cursor=&limit=` | `{ items, next }`. `limit` is 1 to 60, default 24 |
| `GET /products/:id` | One product with its `offers`, or 404 |
| `GET /products/:id/reviews` | `{ items: [{ name, stars, text, date }], counts }`. First names only, the newest 50; `counts` is 5 stars down to 1 |
| `POST /products/:id/open` | empty. Says a customer opened the product; send the token when signed in. 429 after 300 an hour from one address |
| `GET /media/:name` | The public photo of a listed product |

A product's `options` lists the extra choices it may be ordered with (`256`, `512`, `r` for refurbished).

**Boosted products** carry `ad: true`. `/bootstrap` puts up to 4 of them first in `products`, and the first page of `/products` leads with
the ones that match (they are not repeated on later pages). Call `POST /products/:id/open` when a customer opens a product with `ad: true`:
that is what the shop pays for. It costs nothing for any other product, and the same customer counts once a day.

### Account

| Call | Body | Reply |
| --- | --- | --- |
| `GET /me`, `PUT /me` | `name`, `email` | `{ id, phone, name, email, wallet, coins }` |
| `GET /me/data` | | Everything kept about the person |
| `DELETE /me` | | empty. Refused while an order is open or the wallet holds money |
| `GET /addresses`, `POST /addresses`, `PUT /addresses/:id` | `tag, line, area, pin, name, contact`, optional `lat, lng` (both or neither) | the list, or the address with its `id` |
| `DELETE /addresses/:id` | | empty |
| `GET /wishlist` | | the saved product ids |
| `PUT /wishlist/:pid`, `DELETE /wishlist/:pid` | | empty |
| `GET /bag`, `PUT /bag` | `items` (id to quantity) | `{ items }` / empty |
| `GET /wallet` | | `{ balance, coins, txns: [{ t, a, d }] }` |
| `GET /notifications`, `POST /notifications/read` | | the list / empty |
| `POST /devices` | `token` | empty. Registers a phone for push messages, for customers and shops |
| `POST /reviews` | `order, product, stars, text` | `{ ok, id }`. Only for something that was delivered |
| `PUT /files/:name`, `GET /files/:name` | a JPEG, up to 6 MB | empty / the photo. Readable only by its owner |

### Orders

| Call | Body | Reply |
| --- | --- | --- |
| `POST /orders` | below | the order |
| `GET /orders?cursor=` | | `{ items, next }` |
| `GET /orders/:id` | | the order. `to` = `{ tag, line, area, lat?, lng? }`, where it goes |
| `POST /orders/:id/cancel` | | the order. Only before it leaves the shop |

`POST /orders` takes `items` (id to quantity), `offers` (product id to the offer the person saw), `addressId`,
`payment` (`cod`, `upi`, `card`, `nb`, `wallet`), `coupon`, `expectedTotal`, `useWallet`, `useCoins` and `tip`.

- The server works out the total itself. If it differs from `expectedTotal`, the reply is 409 with `total` and `due`; show the bag again.
- `expectedTotal` is what the person pays after coupon, coins, wallet and tip.
- Stock is held in the same transaction. When two people reach for the last piece, one gets it and the other gets 409.
- An auction winner pays through this call too: one item, the auction's product id, quantity 1.

An order is `{ id, st, items, total, date, eta, took, at, parcels, payment, paid, due, code, day }`. `st` is `live`, `delivered` or `cancelled`.
`parcels` is `[{ items, eta, st }]`. `code` is the 4-digit delivery code: the customer tells it to the rider, and no shop ever receives it.
The new phone's order in an exchange also has `exchange` (the booking id) and `exchangeValue` (the old phone plus the bonus, already taken off `total`).

### Bookings: repair, sell, exchange, return, business

| Call | Body | Reply |
| --- | --- | --- |
| `POST /bookings` | `kind` and its details | `{ id, quote }`; exchange adds `bonus`, `due`; return and business give only `id` |
| `GET /bookings` | | `{ repairs, trades, returns }` |
| `POST /bookings/:id/answer` | `ok` | `{ ok }`, plus `order` when a yes placed an exchange order. The customer's yes or no to a changed price |
| `POST /bookings/:id/cancel` | | `{ ok }` |
| `GET /chat/:book/:id`, `POST /chat/:book/:id` | `text` | `[{ me, x, at }]` / `{ ok }`. Phone numbers are hidden. `book` is `orders` (order id), `returns` (return id), or any other word for a booking id |

- `repair`: `brand, model, issues, parts` (`Original`, `Premium`, `Value`), `note, mode` (`Doorstep`, `Pickup and drop`, `Walk in`), `quote, slot, addressId, photos`
- `sell`: `brand, model, storage, on, screen, body, age, battery, faults, kit, imei, quote, slot, addressId, photos, payout` (`upi`, `bank`, `cash`, `wallet`), `payTo` (a UPI id, or `{ account, ifsc }`)
- `exchange`: the same answers with `new` (product id) and `payment`
- `return`: `order, reason, note, slot, refundTo` (`wallet` or `source`), `items, photos`. Open for 7 days after delivery
- `business`: `name, gstin, contact, units`

`photos` is a list of names sent to `/files`, or a count. The server repeats every price itself. An IMEI on the stolen list is refused.
Booking ids start `RP-` (repair), `SL-` (sell), `EX-` (exchange) or `BZ-` (business).

A repair or trade carries `waiting: true` with `quote` or `offer` and `why` when a new price needs an answer. Nothing goes on until the customer answers.

**Exchange.** `new` may name the options, like `m2@256@jade`; the price is worked out for exactly that.

One shop does both halves: it takes the old phone and delivers the new one. The price comes from shops that also buy old phones
(409 if none has it), and only a shop that has the new phone at that price is asked. A shop that sold out is told to pass it on, and if it
runs out before the customer's yes, the exchange moves to another shop, which confirms the price again.

1. The shop accepts the old phone's price, or the customer says yes to a different one. The server then places the order for the new phone
   with the old phone's value and the bonus taken off. It shows in `/orders`, and the trade's `order` holds its id (empty until then).
2. The customer keeps the new phone's price from booking. If no shop has it at that price any more, the exchange is called off and nothing changes hands.
3. `payment: "wallet"` takes the balance from the wallet if it covers all of it. Anything else (`upi`, `cash`, `cod`) is paid at the door.
4. The new phone cannot be delivered until the old one has been collected and marked bought.
5. If the old phone is worth more than the new one, the rest goes to the wallet. If the order is cancelled after the old phone was collected, its value goes to the wallet.
6. A returned exchange phone refunds its price minus the bonus, to the wallet or the way it was paid.

### Auctions

| Call | Body | Reply |
| --- | --- | --- |
| `POST /auctions/:id/bids` | `amount` | `{ ok, bid, bids, winning, won }`. An amount of `buyNow` or more buys at `buyNow`, also for the highest bidder |
| `GET /me/auctions` | | `[{ id, pid, st, bid, winning, endAt }]` |

A bid near the end keeps the auction open for at least two more minutes. A winner has 24 hours to pay.

## Vendor app

Permissions for team members are `orders, jobs, deliver, stock, sell, money`, read from the `can` list on their staff record on every call. The owner has them all.

### Sync

`POST /vendor/sync` with `{ cursor, ops }` answers `{ cursor, changes, gone }`, plus:

- `refused: [{ c, id, why }]` when a record was not accepted
- `more: true` when there is more to fetch; call again with the new cursor

An op is `{ c, rid, op: "put" or "del", r, at }`, at most 200 at a time. `cursor` is opaque; send an empty one the first time.
Books, record fields and the "higher `up` wins" rule are as in the vendor app's contract.

- **Two phones sell the same serial while offline:** the first bill to arrive keeps the unit. The second bill is kept with a `clash` list, the stock is not taken twice, and the shop is told.
- `orders, asks, returns, leads, auctions, carts, payouts, reviews, adbook` are written only by the server. `boosts, coupons, tickets` are copies.
- Before approval only the shop's own details can be saved.
- An order that is the new phone of an exchange has `swap` (the booking id) and `swapValue` (taken off for the old phone and the bonus).
- The `orders` and `returns` records hold their chat in `msgs: [{ me, x, at }]`; `me` is the shop.
- A repair's `mode` reads `Doorstep`, `Pickup` or `Visit shop`.
- An `olds` record may carry `paidBy` (`Cash`, `UPI`, `Card`); anything but cash is booked to the bank.
- A lead has `swap: true` once an exchange order was placed for it, and `old` once the bought phone is in stock.

### Photos and papers

`PUT /vendor/files/:name` and `GET /vendor/files/:name`: JPEG, up to 6 MB, same shop only, encrypted on disk.

### Marketplace actions

All are `POST /vendor/<path>`. Replies carry `changes` and `gone` in the same shape as sync.

| Path | Body | Who |
| --- | --- | --- |
| `apply` | `name, owner, addr, pin, does, gst, bank, docs` and other shop details | owner |
| `papers` / `bank` / `close` | `k, pic` / `name, ac, ifsc` / none | owner |
| `orders/:id/accept`, `orders/:id/refuse` | none / `why` | orders |
| `orders/:id/pack` | `units` (optional: which phones) | orders |
| `orders/:id/send` | `by` (`Own rider`, `Ayodhya Telecom rider`, `Courier`), `rider, phone, awb, units` | orders or deliver |
| `orders/:id/deliver` | `code`. Five wrong codes lock it until the team opens it | orders or deliver |
| `returns/:id/answer`, `returns/:id/got`, `returns/:id/check` | `ok, why` / none / `ok` | orders |
| `repairs/:id/accept`, `repairs/:id/quote`, `repairs/:id/refuse`, `repairs/:id/stage` | `job` / `price, why` / `why` / `stage` (1 to 6) | jobs |
| `repairs/:id/done`, `repairs/:id/back` | `paid` / `why` | jobs or deliver |
| `leads/:id/accept`, `leads/:id/refuse`, `leads/:id/bought` | `offer, why` / `why` / `paid, imei, old` | stock |
| `listings` | the stock record. `pid` from the shared list goes live at once; without it the team checks it first | stock |
| `listings/:id/state`, `listings/:id/remove` | `st` (`live` or `off`) / none | stock |
| `used`, `used/:id/hide` | `id, price, ram, color, health, Condition, Warranty` / none. The team always checks it first | stock |
| `auctions`, `auctions/:id/stop` | `old, start, reserve, buyNow, hours` (1 to 72) / none | stock |
| `boosts`, `boosts/:id` | `id, item, day` / `on` | money |
| `coupons`, `coupons/:id` | `id, code, off` (1 to 50 percent), `min, days` / `on` | money |
| `carts/:id/remind` | `off` (0 to 20 percent) | orders or sell |
| `reviews/:id/reply` | `text` | orders or sell |
| `chat/:book/:id` | `text`. `book` is `orders` (the shop's order id), `returns`, `asks`, `leads` or `tickets` | orders or deliver / orders / jobs / stock |
| `tickets` | `id, title, text` | anyone |
| `posts`, `posts/:id/answer` | `id, x, tag` / `x` | anyone |

**Exchange, at the door.** Check the old phone first, then mark the lead bought, then enter the delivery code; delivery is refused with 409 before that.

- `leads/:id/bought` for an exchange with an order takes `paid` equal to the agreed price. No cash changes hands: the server takes that amount
  from the shop's next payout, because the customer paid for part of the new phone with their old one.
- If the phone is not as described, send `leads/:id/accept` with a new `offer` and `why` even though the lead was already agreed.
  The old order is cancelled, the customer is asked, and a yes places a new one.

**Boosts.** `day` is the most to spend in a day, at least ₹20. The item must be on sale online, and one item has one running boost (else 409).
A boosted product is shown first only while this shop's listing is the one customers get. The shop pays ₹2 when a customer opens it,
once per customer per day, never past `day`, out of its next payout. Boosts pause while the shop would owe more than ₹500.
The `boosts` record holds `views, clicks, orders, spent` (orders placed within 7 days of opening). Each day of spending is one `adbook`
record `{ amt, why, from: "payout", at }` with a negative `amt`: it is not money from the ad balance the shop topped up.

## ERP

The books are the same ones the vendor app syncs, so stock, bills and accounts are never kept twice. The app can work offline
and sync; these calls are for clients that work directly on the server, such as a web counter.

| Call | Body | Who |
| --- | --- | --- |
| `POST /vendor/erp/receive` | `item, cost, price, qty` or `serials, sup, billNo, paid, mode, check, cond, warr, photo` | stock |
| `POST /vendor/erp/units/:id/check` | `failed, grade` (A to D), `note, photos` | stock |
| `POST /vendor/erp/units/:id/return-to-supplier` | none | stock |
| `POST /vendor/erp/bill` | `kind` (`pos`, `bill`, `rough`), `items: [{ id, name, price, qty, serials, gst, hsn }], who, name, phone, off, paid, mode, gstin, state, note` | sell |
| `POST /vendor/erp/credit-note` | `sale, lines: [{ line, qty, serials }], mode, why` | sell or money |
| `GET /vendor/erp/units/:code` | by IMEI or serial: `{ unit, warrantyTill }`. The cost is left out unless the person may see it | stock, sell or jobs |
| `POST /vendor/erp/count` | `codes` scanned: `{ missing, sold, unknown, found }` | stock |

`receive`, `bill` and `credit-note` also reply with the new `id`; the last two add `total`. `mode` is `Cash, UPI, Card, Bank, Old` or `Credit`.
A `bill` to a customer with a phone number also adds loyalty coins, by the shop's own coin rule, and replies `coins`. Credit notes do not take coins back.
In `serials` one entry is one phone; two IMEIs of the same phone go together as `"imei1,imei2"` or a pair.

- One serial can be in stock once per shop. An IMEI must pass its check digit.
- Several tills selling the same phone together: one bill is made, the others get 409.
- A returned phone goes to `check` and is sold again only after it passes.

### Reports

All are `GET /vendor/erp/reports/<name>` and are worked out from the books each time. Dates look like `2026-12-31`.

| Name | Query | Who |
| --- | --- | --- |
| `journal`, `profit-loss` | `from, to` | money |
| `trial-balance`, `balance-sheet` | `on` | money |
| `sales` | `from, to` | money or sell |
| `stock` | | stock or money |
| `dues` (customers) | | money or sell |
| `suppliers` | | money or stock |
| `gstr1`, `gstr1.xlsx`, `gstr1.zip` | `month` like `2026-12` | money |

GSTR-1 is a **draft for the shop's accountant**. The JSON form lists `warnings` to settle first.

## Reading documents (OCR)

For shops and the team only, 120 an hour. Neither the photo nor the words are kept.

| Call | Body | Reply |
| --- | --- | --- |
| `POST /ocr/scan?type=invoice`, `label` or `id` | a JPEG or PNG, up to 6 MB | `{ type, confidence, fields, text }` |
| `POST /ocr/parse` | `type, text` (words the phone already read) | `{ type, fields }` |

- `invoice`: `supplier, gstin, gstinValid, state, billNo, date, total, imeis`
- `label`: `imeis, serial, model, storage, mrp`
- `id`: `kind, number, last4, born`. A full Aadhaar number is never given back, and `text` is left out

The answers are suggestions. A person must check them before saving.

## Team endpoints (for the dashboard)

Sign in with `POST /admin/login` (`username, password, otp`). A code signs in once. Roles: `owner` may do everything,
`admin` everything below except what is marked owner, `approver` shops and listings, `support` orders, returns, bookings,
customers and tickets. Every change is written in the audit log.

**Every list** takes `after` (the `next` of the page before), `limit` (25, at most 100), `q`, `st`, `from` and `to`
(`YYYY-MM-DD`, Indian days) and replies `{ items, next, total }`, with `counts: { <st>: n }` where the list has tabs.
Changes reply `{ ok: true }`; refusals reply `4xx { message }`.

### My account and the team

| Call | Body and reply | Who |
| --- | --- | --- |
| `GET /admin/me` | `{ id, username, role, totp, totpRequired, createdAt }` | any |
| `POST /admin/me/password` | `{ current, next }` (12+). Signs out my other sessions | any |
| `POST /admin/me/totp/start` → `confirm` | `{}` → `{ secret, uri }`; then `{ otp }`. 409 if one is already set up | any |
| `POST /admin/me/totp/off` | `{ password, otp }`. Refused in production | any |
| `GET /admin/staff` | items `{ id, username, role, active, totp, locked, createdAt, lastSignInAt }` | owner |
| `POST /admin/staff` | `{ username, role, password }` → `{ ok, id }`; in production also `otpauth`, shown once | owner |
| `POST /admin/staff/:id` | `{ role?, active? }`. `active: true` also unlocks. Not your own role or switch; one owner always stays | owner |
| `POST /admin/staff/:id/password`, `/reset-totp` | `{ password }` / `{}`. Not for yourself | owner |

Any change to someone ends their sessions.

### Home, reports, search

| Call | Reply | Who |
| --- | --- | --- |
| `GET /admin/stats` | `shopsWaiting, shopsLive, shopsSuspended, listingsWaiting, returnsForTeam, bookingsUnplaced, ordersLive, ordersPaying, ordersToday, salesToday, customers, refundsFailed, ticketsOpen, payoutsWaiting, codesLocked, parcelsLate, ordersUnaccepted` | any |
| `GET /admin/analytics?from&to` | `{ from, to, totals, previous, byDay, byCategory, byPayment, topProducts, topShops, byPin, bookings }`. 30 days when not said, at most 400 | admin |
| `GET /admin/search?q=` | `{ orders, shops, customers, products, bookings }`, 5 each, only what the role may see | any |
| `GET /admin/audit` | `actor, action, shop, q, from, to`; items add `actorName`; also `actions` | admin |
| `GET /admin/system` | `{ version, startedAt, env, database, sms, payments, ocr, push, files, migrations }` | admin |

**Sales** are the order totals of every order placed on those days that is not cancelled and not still waiting for payment.
`topProducts`, `byCategory` count the items themselves; `topShops` count parcel values.

### Shops, listings, catalogue

| Call | Body or query, reply | Who |
| --- | --- | --- |
| `GET /admin/shops`, `/shops/:id` | list items add `area, createdAt, rating, ratings, orders`; one shop adds `docs`, `bank` (owner, admin; audited) and `stats { orders, sales, fee, returns, openBookings, liveOffers, rating, ratings }` | approver |
| `GET /admin/shops/:id/offers`, `/staff`, `/files/:name` | offers `{ id, productId, itemId, name, price, mrp, qty, reserved, st, why, held, updatedAt }`; staff `{ id, name, phone, can }` (read only) | approver |
| `GET /admin/shops/:id/ledger` | `{ balance, held, payable, items: [{ day, ref, memo, debit, credit }] }` | admin |
| `POST /admin/shops/:id/approve, fix, papers` | `fee` / `why` / `k, ok, why` | approver |
| `POST /admin/shops/:id/suspend, restore, close, fee`, `/logout-everyone/:shopId` | `why` / none / none / `fee` / `why` | admin |
| `GET /admin/listings` | `st` = `review` (default), `live`, `rejected`, `gone`, `all`. `photos` are names to load from `/admin/shops/:shopId/files/:name` | approver |
| `POST /admin/listings/:id/approve`, `/reject` | `productId` or `name, cat, sub, brand, spec, eta` / `why` | approver |
| `GET /admin/offers?shopId` | listings on sale, with `product, shopId, shop, held` | admin |
| `POST /admin/offers/:id` | `{ st: 'live' \| 'off', why }`. Stopped by the team stays stopped until the team turns it on | admin |
| `GET /admin/products?cat&brand`, `/products/:id` | items add `photo, offers, price, stock`; one adds `offers[]`, `rating, reviews` | approver |
| `PUT /admin/products/:id` | `cat, sub, name, img, brand, spec, extra, sort, st` | admin |
| `PUT /admin/files/:name.jpg` | the JPEG (up to 6 MB) → `{ url: '/media/<name>' }`, public. Put the url in a product's `extra.photo`. A new photo needs a new name | admin |
| `GET /admin/reviews?stars&hidden&shopId&productId` | | support |
| `POST /admin/reviews/:id` | `{ hidden, why }`: leaves the public list and the average | support |
| `GET /admin/coupons?active`, `POST /admin/coupons`, `/coupons/:code` | `code, t, d, save, min, rule, firstOnly, days` / `active` | admin |
| `GET\|PUT /admin/content/:k` | `data` | admin |

**Content.** Every key except `houseShop` and `settings` reaches customers through `/bootstrap` within 30 seconds:
`store, modules, brands, banners, promos, kits, bankOffers, trust, tutorials, shop, sellBrands, baseValue, repairs,
repairStages`. The server itself works out money from `store.milestones` (order totals), `repairs` prices (repair quotes),
`baseValue` and `sellBrands` (sell quotes) and `houseShop` (who takes walk-in repairs). **`store.freeDeliveryAbove` is not
applied by the server**: there is no delivery charge to waive. `promos` shows only those whose coupon is live.

### The day's work

| Call | Body or query, reply | Who |
| --- | --- | --- |
| `GET /admin/customer-orders?payment&kind&shopId&userId` | `kind` = `normal, auction, exchange`; items `{ id, st, createdAt, etaAt, userId, customer, phone, total, due, payment, payState, itemCount, parcels }` | support |
| `GET /admin/customer-orders/:id` | the order, `customer`, `address`, money parts, `shipments[]`, `returns[]`. Never the delivery code | support |
| `GET /admin/orders?shopId` | parcels, with `userId, customer, phone, items, carrier, eta` | support |
| `POST /admin/shipments/:id/delivered, cancel, unlock-code` | `why` / `why` / none | support |
| `GET /admin/returns`, `/returns/:id` | `st` = `team` (default) or `all` or one state; one has `note, slot, reply, msgs, photos` | support |
| `GET /admin/users/:userId/files/:name` | a customer's photo (audited) | support |
| `POST /admin/returns/:id/decide` | `ok, why, restock` | support |
| `GET /admin/bookings?kind&unplaced&shopId&userId` | with no filter: what waits for a shop. `counts` by state, `kinds` by kind | support |
| `GET /admin/bookings/:id`, `/:id/shops` | everything about it, `photos, tried, address`, `payTo` (owner, admin; audited); shops that may take it | support |
| `POST /admin/bookings/:id/assign, cancel, close` | `shopId` / `why` / `note` (business enquiries) | support |
| `GET /admin/tickets`, `POST /admin/tickets/:shopId/:id/reply` | `text, close` | support |
| `GET\|POST /admin/stolen-imeis`, `DELETE /admin/stolen-imeis/:imei` | `imei, note` | support |

### Customers

| Call | Body or query, reply | Who |
| --- | --- | --- |
| `GET /admin/users` | `st` = `active, blocked`; items `{ id, name, phone, email, wallet, coins, blocked, createdAt, orders, spent, lastOrderAt }` | support |
| `GET /admin/users/:id` | that plus `addresses, txns, counts, bag` (audited) | support |
| `POST /admin/users/:id/block` | `blocked, why` | admin |
| `POST /admin/users/:id/wallet` | `{ kind: 'wallet' \| 'coins', amount, why }`, signed whole number, **needs `idempotency-key`**, never below zero, customer told | admin |
| `GET /admin/wallet/txns?kind` | also `totals { balanceAll, coinsAll }` | support |
| `GET /admin/carts?idleHours=24` | items `{ userId, customer, phone, items, value, updatedAt, remindedAt }` | support |
| `POST /admin/carts/:userId/remind` | once a day | admin |
| `POST /admin/messages` | `{ to: 'customers' \| 'shops' \| 'customer' \| 'shop', id?, title, body, go? }`, **needs `idempotency-key`** → `{ ok, sent }` | admin |
| `GET /admin/messages` | history `{ id, to, toId, title, body, sent, by, at }` | admin |

### Money

| Call | Body or query, reply | Who |
| --- | --- | --- |
| `GET /admin/payments`, `/refunds` | online payments and money sent back | admin |
| `POST /admin/refunds/:id/retry`, `/wallet` | for a refund that failed | admin |
| `GET /admin/payouts/due`, `/payouts?shopId`, `/payouts/:id` | one has `lines` and `shipments` | admin |
| `POST /admin/payouts`, `/payouts/:id/sent` | `shopId` → `{ ok, id, amt }` / `utr` | admin |
| `GET /admin/ledger?from&to`, `/ledger/entries?account&party` | account totals; entries with their lines | admin |
| `GET /admin/boosts?shopId` (`st` = `on, off`) | `{ id, shopId, shop, itemId, name, dayCap, active, held, why, views, clicks, orders, spent, createdAt }` | admin |
| `POST /admin/boosts/:shopId/:id` | `{ active, why }`. A team stop stays until the team starts it | admin |
| `GET /admin/auctions`, `/auctions/:id` | `winner` when won or paid; one has `bids` (a list) and `bidCount` | admin |
| `POST /admin/auctions/:id/stop` | `why`: deposits go back, bidders and shop told | admin |
| `GET /admin/settings` | `{ defaultFeePct, payoutHoldDays, returnDays, boostPricePerOpen, boostMinPerDay }` | admin |
| `PUT /admin/settings` | any of them; payouts must be held at least as long as returns are open | owner |

The server uses these settings at once: the fee of a new shop, the payout hold, the return window, and boost prices.

### Connectors (owner)

`GET /admin/connectors` → `{ items: [{ id, name, note, enabled, ready, on, mode, status, checkedAt, message, fields, settings, webhookPath?, updatedAt }] }`
with `id` = `razorpay, olamaps, sms, push`, `status` = `off, missing, untested, ok, failed` and
`fields: [{ key, label, secret, set, source, masked, hint | value }]` (`hint` = last four of a long secret; `value` only for
the Razorpay key id and the SMS address). Secrets never come back.

- `PUT /admin/connectors/:id` `{ values, settings, enabled }`: an empty or missing value keeps what is saved. The Razorpay key id and secret change together.
- `POST /admin/connectors/:id/enable` `{ on }`; `POST /admin/connectors/:id/test` (`phone` for SMS) → `{ ok, note, message }`; `DELETE /admin/connectors/:id` goes back to `.env`.

## What the apps still need to change

The apps are worked on separately; this list is as the server's side last saw them.

**Customer app**

1. Call `POST /products/:id/open` when a product with `ad: true` is opened, and mark it "Sponsored". Without the call no boost is ever charged.
2. Bank offers are shown but no bank deal is worked out by the server. Remove them until there is a real one.

**Vendor app**

1. Show `clash` on a bill kept from sync, so the shop sees one that needs fixing.
2. Leave `adbook` records with `from: "payout"` out of the ad balance the shop topped up.

**Decisions where the contracts differ**

- **Credit notes.** The vendor contract asks for one unbroken series per shop. Phones work offline and the server also makes notes, so each has its own series
  (server numbers end in `-SV`). GSTR-1 lists each series on its own. An accountant should confirm this.
- **Offering an order.** An order goes to one shop at a time and moves to the next if refused, so two shops never race for it.
- **HSN summary.** The server splits it into business and consumer tables as in the official template. The app's CSV has one table.
- **Cash from an own rider.** The server's account book counts cash the shop's own rider collected. The app's does not yet.

## Online payment (Razorpay)

`GET /config` (no sign-in) answers `{ env, onlinePayments, paymentTestMode, maps }`. `env: "staging"` or `"development"` means not live.

`POST /orders` with `payment` `upi`, `card` or `nb` and money still due now answers the order with `st: "paying"`, `paid: false`, an empty `code` and
`pay: { gateway: "razorpay", keyId, orderId, amount, currency, name, description, prefill, timeout, expiresAt, testMode }` (`amount` is in paise).

1. Open Razorpay checkout with `key = keyId`, `order_id = orderId`, and `amount, currency, name, description, prefill, timeout` as given.
2. On success send `razorpay_order_id, razorpay_payment_id, razorpay_signature` to `POST /orders/:id/pay/verify`; it answers the order, now `live`.
   409 or 503 there means "not confirmed yet": poll `GET /orders/:id`; the server keeps checking.
3. On failure or closed checkout, offer "Pay now" (`POST /orders/:id/pay` gives the same `pay` again) or cancel (`POST /orders/:id/cancel`).

- An unpaid order holds stock for 20 minutes (sample value), then turns `cancelled` and everything put down comes back. No shop sees it before payment.
- A person has one unpaid order at a time; a new order closes the old one. The bag is kept until payment.
- If Razorpay cannot be reached, `POST /orders` answers 409 with the held order's `id`: call `/orders/:id/pay`.
- Refunds to the original method are queued and sent by the server; wallet refunds are instant.
- `POST /webhooks/razorpay` is for Razorpay only (needs a public https address and `RAZORPAY_WEBHOOK_SECRET`). Without it the server asks Razorpay itself.
- Test mode: UPI id `success@razorpay` succeeds, `failure@razorpay` fails.

## Maps (Ola Maps, through this server only)

Show "Ola Maps" on any screen with this data, linking to `https://www.openstreetmap.org/copyright` (their terms require it).
All need sign-in (customer, shop or team). Places are `latitude,longitude`.

| Call | Reply |
| --- | --- |
| `GET /maps/search?q=&near=` (3 letters or more; wait for a pause in typing) | `{ items: [{ id, title, subtitle, address, lat, lng, metres }] }` |
| `GET /maps/reverse?at=` | `{ address, line, area, city, state, pin, lat, lng }` |
| `GET /maps/route?from=&to=` | `{ metres, seconds, line }` (`line` is an encoded polyline) |
| `GET /maps/session` | `{ style, image, expiresAt, centre, attribution }` |

Give `style` to a MapLibre map as its style address. `image?at=&zoom=&w=&h=` is a still PNG. Both work without headers until `expiresAt` (about 12 hours).
