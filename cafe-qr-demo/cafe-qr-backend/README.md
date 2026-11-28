# Café QR ordering: backend

Runs the real logic behind the design: menu, pay-first orders, payments, alerts, café status (open / busy / closed / offline), refunds, staff roles, live updates.
Node 22.5+, **no dependencies** (built-in HTTP server and SQLite).

## Quick start in VS Code
1. Install Node.js 22.5 or newer (nodejs.org, LTS) and VS Code.
2. In VS Code: File > Open Folder > choose this `cafe-qr-backend` folder.
3. Open the terminal (Terminal > New Terminal) and run `npm start`. (Or press F5 and pick "Run server".)
4. Open `http://localhost:3000/dash?cafe=demo`, sign in as Owner / `111111`, then `http://localhost:3000/c/demo` in another tab.

```bash
npm test              # 19 end-to-end tests
npm start             # dev server on :3000 with a demo café
```
Then open:
- **Customer app:** `http://localhost:3000/c/demo` (English/Urdu, tracking bar, all payment methods in sandbox)
- **Staff dashboard:** `http://localhost:3000/dash?cafe=demo` (sign in here first: it reports the café as online. With no staff tablet signed in, online ordering shows as offline by design)
Dev sign-in (demo café `demo`): Owner `111111`, Cashier `222222`, Barista `333333`.

## Demo mode (for presentations)
Set `DEMO_MODE=1`. The café is always online (no tablet needs to be signed in), a "DEMO · sandbox payments" ribbon appears on every page, the dashboard gets "Reset demo" and "simulate internet outage" buttons, and `/inbox` shows the alerts the system would send. See `DEPLOY-DEMO.md` (public link) and `DEMO-SCRIPT.md` (5-minute walkthrough). Never use demo mode with real customers.

## What is real and what is a sandbox
| Piece | Today | To go live |
|---|---|---|
| Raast, JazzCash, Easypaisa, card | **Sandbox** providers with the final interface and signed webhooks | Implement the adapter in `src/payments/` (`liveProvider`), set `PAYMENTS_<NAME>=live` and a real `PAYMENT_WEBHOOK_SECRET`. Nothing else changes |
| WhatsApp + SMS alerts | **Mock** channels (messages logged to the `notifications` table) | Replace the adapters in `src/app.js` with the WhatsApp Business API and an SMS gateway |
| Counter payments (cash/card machine) | Real: cashier marks paid | none |

A provider set to `live` without an adapter returns HTTP 501 instead of pretending to work. Sandbox simulation endpoint (`/api/sandbox/...`) is removed when `NODE_ENV=production`.

## Rules built in
- **Pay first:** an order is `awaiting_payment` and invisible to the barista until fully paid. Unpaid counter orders auto-cancel after 10 min, online ones after 15.
- **Prices come from the server.** The client only sends item ids, options and quantities.
- **Customer can edit/cancel until preparing starts**; after that the API tells them to go to the counter. Counter staff can cancel, change (collecting or refunding the difference) and remake.
- **Refunds:** cash orders → cash; everything else → credit on the next order. Staff refunds above Rs. 1,000 wait for the owner. Late or duplicate payments are returned as credit automatically.
- **Café status:** open / busy (+N min) / closed (custom message) / offline. If no staff tablet has sent a heartbeat for 45 s the café is treated as offline (outage) and online ordering pauses; walk-in orders at the counter keep working.
- **Roles:** barista (orders, stock), cashier (orders, counter tools), owner (everything, approvals, menu, settings, audit). Every action is logged.
- Staff PINs are 6 digits, hashed (scrypt), with lockout after 5 wrong tries; sessions last 12 h.

## API (JSON)
Public: `GET /api/cafes/:slug` · `POST /api/cafes/:slug/orders` · `GET /api/orders?tokens=a,b` · `GET /api/orders/:token` · `POST /api/orders/:token/pay` · `POST /api/orders/:token/cancel` · `PUT /api/orders/:token/lines` · `GET /api/cafes/:slug/credit?phone=` · `POST /api/webhooks/:provider`
Live updates (SSE): `/api/orders/:token/events`, `/api/cafes/:slug/events`, `/api/staff/events?access_token=`
Staff (`Authorization: Bearer …`): `POST /api/staff/login` · `/me` · `/heartbeat` · `/orders` (+ `/find`, `/:id/advance|mark-paid|cancel|remake|remind`, `PUT /:id/lines`) · `/refunds` · `PUT /cafe/status` · `PUT /cafe` · `/menu` · `/audit` · `/summary` · `/users`

## Deploying
1. Any host that runs Node 22.5+ (a small VPS, Railway, Fly.io, Render). Keep the `DB_PATH` file on a persistent disk and back it up.
2. Env: `NODE_ENV=production`, `PORT`, `DB_PATH`, `PUBLIC_URL` (used in alert links), `ALLOWED_ORIGINS` (your app's domain), `PAYMENT_WEBHOOK_SECRET`, `TRUST_PROXY=1` if behind a proxy. Put it behind HTTPS.
3. First café: `DB_PATH=… npm run create-cafe -- <slug> "<Name>" <ownerName> <6-digit PIN>`; the owner adds the menu and staff.
4. Run a sweep timer (already in `npm start`) and keep **one** instance: SQLite and the live-update bus are single-process.

## Front-ends (in `public/`, no build step)
`index.html` is the customer app (served at `/c/<café>` and `/o/<order token>`, the link inside alerts). `dash.html` is the staff dashboard (`/dash`): orders board, counter tools, stock, refunds and approvals, activity and settings, outage banner, live updates. Both talk only to the API above. In sandbox mode the payment screen shows “Simulate” buttons in place of the bank's app.

## Not built yet (next steps)
Per-café menu import, QR code generation/printing for the signs, rate limits shared across instances, real provider adapters, and privacy/retention rules for phone numbers.
