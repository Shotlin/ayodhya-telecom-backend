# Ayodhya Telecom backend

One server for the customer app, the vendor app and the shop ERP. It keeps orders, stock, repairs, bills, accounts, GST
reports, payouts and approvals, and it reads text from bills and labels. The full list of calls is in [docs/API.md](docs/API.md).

## Run it on this PC

You need Node 24 or newer and Docker.

```
npm install
npm run setup
npm run db:up
npm run migrate
npm run seed -- --demo
npm start
```

- `setup` writes a private `.env` with new secrets. It never replaces one that is there.
- The database runs in its own container, `ayodhya-db`, on port 5470. Stop it with `npm run db:stop`.
- `seed -- --demo` adds sample shops, products and stock. Without `--demo` it adds only the storefront content.
- The server answers at `http://127.0.0.1:8300`. Open `/health` to check it.
- On this PC no real text message is sent: the sign-in code is printed in the server's window.

Make the first team member (it asks for a password, then shows a code for an authenticator app once):

```
npm run admin -- yourname owner
```

Connect an app to it:

```
flutter build web --release --no-web-resources-cdn --dart-define=API_BASE=http://127.0.0.1:8300/v1
```

## Run it in Docker

```
docker compose --profile app up -d --build
```

The container `ayodhya-api` serves the same port, so stop `npm start` first. It runs in **staging** mode: sign-in codes are
printed in `docker logs ayodhya-api` and payments use test keys. A real server sets `API_ENV=production`, and then needs a
text message gateway, `ORIGINS`, live payment keys, https in front, and an authenticator for every team member.
Make a team member inside it with `docker exec -it ayodhya-api node scripts/admin.ts yourname owner`.
Uploaded files live in the volume `ayodhya_files`.

`GET /health` says the server is up; `GET /ready` also checks the database, its migrations and file storage.

## Back up and restore

```
npm run backup
npm run restore -- backups/<folder>
```

A backup holds the database and the uploaded files, with checksums; the newest 14 are kept. `restore` puts it into a new
database, `ayodhya_restore`, so it can be checked. To replace the live one, stop the API and add `--live --yes`.
Copy backups off this PC, and keep `DATA_KEY` from `.env` separately: without it the photos in a backup cannot be read.

## Check it

```
npm run typecheck
npm test
```

The tests use their own database, `ayodhya_test`, and empty it each time. They cover sign-in and permissions, money sums, two people
buying the last piece, two tills selling one phone, repeated requests, offline conflicts, accounts and GST,
exchanges, paid boosts and loyalty coins, online payment, the dashboard, many people at once, and junk sent to every route.

`npm run load -- 30 100` drives 100 pretend people at the server for 30 seconds, against the test database. On this PC it
answered about 440 calls a second, 95 in 100 within half a second.

## Where things are

| Folder | What it holds |
| --- | --- |
| `src/market` | Catalogue, orders, bookings, auctions, customer accounts |
| `src/vendor` | What shops do online |
| `src/books` | The shop's own books: sync, stock, conflicts |
| `src/erp` | Receiving, billing, credit notes, accounts, GSTR-1 |
| `src/admin` | Calls for the team's dashboard |
| `src/ocr` | Reading bills, labels and ID papers |
| `migrations` | Database changes, applied in order. Add a new file; never edit one already used |

## Before real customers use it

These need accounts or decisions from the business. Until then safe stand-ins are used, and production refuses to start with the pretend ones.

| Needed | Now |
| --- | --- |
| Text message provider, with the messages registered for India (DLT) | Codes are printed in the server window |
| Payment gateway | Razorpay in test mode. Going live needs live keys, a public https address and the webhook secret |
| Push messages (Firebase) | Written to the log |
| Sending payouts to banks | The team pays by hand and enters the bank reference |
| Hosting, a domain with HTTPS, and backups copied elsewhere on a timer | Runs on this PC; `npm run backup` by hand |
| Shop fee, delivery costs, return days, legal text | Sample values |
| An accountant to check GST, credit note numbers and marketplace tax | Reports are drafts |

- **Back up `DATA_KEY` from `.env` somewhere safe.** Without it, stored papers, bank details and photos cannot be read.
- Never commit `.env`. It is already ignored.
- Photos are kept on the server's disk. Move them to object storage before running more than one server.

## Sample values to settle

These work today with made-up numbers. The business has to decide the real ones.

| What | Now | Where |
| --- | --- | --- |
| New shop's fee, payout hold, return days | 5%, 7, 7 | dashboard settings |
| Price of one opened boosted product | ₹2 | dashboard settings |
| Least a shop may set for a day of boost | ₹20 | dashboard settings |
| Boosts pause when a shop would owe more than | ₹500 | `src/market/ads.ts` |
| Boosted products put first | 4 | `src/market/ads.ts` |
| Exchange bonus | ₹3,000 | `src/market/bookings.ts` |

Rules chosen the same way, to confirm:

- A boost is charged once per customer per day (by address when not signed in), only while that shop's listing is the one customers get.
  The money comes out of the shop's next payout.
- An exchange customer keeps the new phone's price they saw. If nobody has it at that price, the exchange is called off.
- The exchange balance is paid from the wallet or at the door, never charged online afterwards.
- A returned exchange phone refunds its price minus the bonus. If the order is cancelled after the old phone was collected, its value goes to the wallet.
- A credit note does not take back loyalty coins (the vendor app does the same).

## The four repositories

| Repository | What it is |
|---|---|
| [Shotlin/ayodhya-telecom-user-app](https://github.com/Shotlin/ayodhya-telecom-user-app) | Customer app and website (Flutter) |
| [Shotlin/ayodhya-telecom-vendor-app](https://github.com/Shotlin/ayodhya-telecom-vendor-app) | Shop partners’ app and ERP (Flutter) |
| **this one** | The one server all of them talk to (Node, PostgreSQL) |
| [Shotlin/ayodhya-telecom-dashboard](https://github.com/Shotlin/ayodhya-telecom-dashboard) | Master admin dashboard (Next.js) |

To run the whole system on one PC: start this server in Docker, then the dashboard
(`docker compose up -d --build` in its folder), then build the two apps with
`--dart-define=API_BASE=http://127.0.0.1:8300/v1`. Set `ORIGINS` if a website is served from another address in production.
