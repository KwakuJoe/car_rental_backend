# Wynk Car Rental - backend

The API behind Wynk Car Rental. It serves the public booking website and the staff dashboard. The frontend (Next.js) lives in its own repo, `wynk_rental_frontend`, and reaches this API through its server.

Built with AdonisJS 7, Lucid on Postgres, VineJS and Japa.

## What it does

- **Website bookings:** car listings, prices, an availability calendar, booking with delivery to the customer's address, and payment in full by MoMo or bank transfer (staff verify it).
- **Staff dashboard:** fleet, pricing, customers and their documents, bookings, check-out and check-in with inspections, payments, invoices, expenses, maintenance, incidents and fines, reports, and roles and permissions.
- **Messages:** SMS (mNotify) and email (SMTP) to customers and staff, sent through a queue. Every message is logged.

## Run it locally

Requirements: Node 24 and Postgres.

```bash
npm install
cp .env.example .env    # then fill it in: DB_*, APP_KEY, ...
node ace migration:run
node ace db:seed --files database/seeders/role_permission_seeder.js
node ace business:create # the business and its owner; prints a temporary password once
npm run dev              # the API, on PORT
node ace queue:work      # the worker: sends messages and runs the scheduled jobs
```

Sample data: `node ace demo:seed` adds a month of demo data (cars, customers, bookings, payments, expenses). Use it on an empty install only. It refuses to run if demo cars exist, and in production it needs `--force`.

## Tests

```bash
npm test          # uses .env.test and the car_rental_db_test database
npm run typecheck
npm run lint
```

Tests never send SMS or email, and never call Cloudinary.

## Useful commands

| Command                   | What it does                                                  |
| ------------------------- | ------------------------------------------------------------- |
| `business:create`         | Set up the business and its owner account                     |
| `password:reset`          | Give a staff member a new temporary password                  |
| `demo:seed`               | Add a month of demo data                                      |
| `messages:send`           | Send messages left pending (the worker normally does this)    |
| `messages:reminders`      | Send customer reminders that are due                          |
| `bookings:expire-holds`   | Expire unpaid holds and free their cars                       |
| `bookings:check-overdue`  | Alert staff about cars not returned on time                   |
| `check:document-expiries` | Alert staff about vehicle documents running out               |
| `files:cleanup`           | Delete uploaded ID scans and receipts never saved to a record |

The worker runs the scheduled ones on its own (see `start/scheduler.ts`).

## Deploying (Railway)

There are two services from this repo:

- **Web:** uses `railway.json`. It builds, runs migrations and the role seeder before each deploy, then starts `node build/bin/server.js`.
- **Worker:** uses `railway.worker.json` and starts `node build/ace.js queue:work`.

In production:

- Set `PROXY_SECRET` to the same value as the frontend's `BACKEND_PROXY_SECRET`. Without it, every visitor shares one rate limit.
- Set the Cloudinary, mNotify and SMTP variables. Without them, file uploads fail and messages are logged as skipped.
- For the dashboard's Emails page, set `IMAP_USER` and `IMAP_PASSWORD` to the Hostinger mailbox (usually the same account as `SMTP_*`). `IMAP_HOST` and `IMAP_PORT` default to `imap.hostinger.com:993`.

`prompt-reference/setup_command.txt` has the full list of variables and steps.

Deploy the backend and frontend together when an API change touches both.
