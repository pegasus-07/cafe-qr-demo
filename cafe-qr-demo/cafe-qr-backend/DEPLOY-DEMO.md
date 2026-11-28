# Putting the demo online (Railway or Render)

Goal: a public web address you can open on any phone in a bank or café meeting. This is a **demo**: sandbox payments, no real money, no real messages, data resets when the server restarts.

## 1. Get the project onto GitHub (no coding needed)
1. Create a free account at github.com and press **New repository** (name it `cafe-qr-demo`, keep it **Private**).
2. On the empty repository page choose **uploading an existing file** and drag in everything inside the `cafe-qr-backend` folder (including `src`, `public`, `test`, `Dockerfile`, `package.json`). Press **Commit changes**.

## 2. Create the server (pick one)
**Railway** (suggested): railway.app → **New Project** → **Deploy from GitHub repo** → pick `cafe-qr-demo`. It finds the Dockerfile on its own. Open the service → **Settings → Networking → Generate Domain**.

**Render**: render.com → **New → Web Service** → connect the repo → Runtime **Docker** → choose a paid always-on instance (free instances go to sleep, and a sleeping server is a bad look in a meeting) → Create.

Menus change from time to time; if a name differs, look for the closest one. If your card is declined, try the other host.

## 3. Settings (Variables / Environment)
| Name | Value |
|---|---|
| `DEMO_MODE` | `1` |
| `DEMO_OWNER_PIN` | any 6 digits you choose |
| `DEMO_CASHIER_PIN` | any 6 digits |
| `DEMO_BARISTA_PIN` | any 6 digits |
| `PAYMENT_WEBHOOK_SECRET` | a long random phrase |
| `PUBLIC_URL` | the address your host gave you, e.g. `https://cafe-qr-demo.up.railway.app` |
| `TRUST_PROXY` | `1` |

Do **not** set `DB_PATH` (the demo keeps data in memory and starts clean on every restart). Run **one** copy of the server only.

## 4. Check it
- Dashboard: `https://<your-address>/dash?cafe=demo` (name `Owner`, your owner PIN)
- Customer app: `https://<your-address>/c/demo`
- Phone inbox (alerts the system would send): `https://<your-address>/inbox`

Make QR codes of the customer address with any free QR generator and print them for the table.

## Not for real customers
This setup uses sandbox payments, which anyone with the link can complete without paying. For a real café pilot you will switch off demo mode, add a persistent disk, and connect real payment and messaging accounts (see README).
