import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cafes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  tagline TEXT,
  wifi_ssid TEXT,
  wifi_password TEXT,
  order_prefix TEXT NOT NULL DEFAULT 'A',
  tax_rate REAL NOT NULL DEFAULT 0.16,           -- placeholder: verify provincial rules
  service_mode TEXT NOT NULL DEFAULT 'counter',  -- counter | table
  status TEXT NOT NULL DEFAULT 'open',           -- open | busy | closed | offline (manual)
  busy_extra_min INTEGER NOT NULL DEFAULT 10,
  pause_message TEXT,
  payment_methods TEXT NOT NULL DEFAULT '["raast","jazzcash","easypaisa","card"]',
  heartbeat_required INTEGER NOT NULL DEFAULT 1,
  last_heartbeat INTEGER,
  order_day TEXT,
  order_seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS staff (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cafe_id INTEGER NOT NULL REFERENCES cafes(id),
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('barista','cashier','owner')),
  pin_salt TEXT NOT NULL,
  pin_hash TEXT NOT NULL,
  UNIQUE (cafe_id, name)
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS menu_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cafe_id INTEGER NOT NULL REFERENCES cafes(id),
  category TEXT NOT NULL,
  name TEXT NOT NULL,
  name_ur TEXT,
  description TEXT,
  description_ur TEXT,
  base_price INTEGER NOT NULL CHECK (base_price >= 0),
  available INTEGER NOT NULL DEFAULT 1,
  options TEXT NOT NULL DEFAULT '[]',
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cafe_id INTEGER NOT NULL REFERENCES cafes(id),
  number TEXT NOT NULL,
  token TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL,  -- awaiting_payment | received | preparing | ready | collected | cancelled
  pay_method TEXT NOT NULL,  -- online | counter
  phone TEXT,
  name TEXT,
  lang TEXT NOT NULL DEFAULT 'en',
  table_no TEXT,
  subtotal INTEGER NOT NULL,
  tax INTEGER NOT NULL,
  total INTEGER NOT NULL,
  est_mins INTEGER,
  remakes INTEGER NOT NULL DEFAULT 0,
  cancel_reason TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  paid_at INTEGER,
  preparing_at INTEGER,
  ready_at INTEGER,
  collected_at INTEGER,
  cancelled_at INTEGER,
  reminded_at INTEGER
);
CREATE INDEX IF NOT EXISTS orders_cafe_status ON orders (cafe_id, status);
CREATE TABLE IF NOT EXISTS order_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  item_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  name_ur TEXT,
  options TEXT NOT NULL DEFAULT '{}',
  option_labels TEXT NOT NULL DEFAULT '[]',
  unit_price INTEGER NOT NULL,
  qty INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  provider TEXT NOT NULL,   -- raast | jazzcash | easypaisa | card | credit | counter_cash | counter_card | counter_other
  status TEXT NOT NULL,     -- pending | succeeded | failed | expired
  amount INTEGER NOT NULL,
  refunded_amount INTEGER NOT NULL DEFAULT 0,
  provider_ref TEXT,
  instructions TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS payments_provider_ref ON payments (provider, provider_ref) WHERE provider_ref IS NOT NULL;
CREATE TABLE IF NOT EXISTS refunds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cafe_id INTEGER NOT NULL,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  amount INTEGER NOT NULL,
  method TEXT NOT NULL,     -- cash | credit | original
  status TEXT NOT NULL,     -- pending_approval | due | done | rejected
  reason TEXT,
  requested_by TEXT,
  decided_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS credit_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cafe_id INTEGER NOT NULL,
  phone TEXT NOT NULL,
  delta INTEGER NOT NULL,
  reason TEXT NOT NULL,
  order_id INTEGER,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS credit_phone ON credit_entries (cafe_id, phone);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cafe_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cafe_id INTEGER,
  order_id INTEGER,
  channel TEXT NOT NULL,    -- whatsapp | sms
  to_phone TEXT NOT NULL,
  template TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,     -- sent | failed
  error TEXT,
  at INTEGER NOT NULL
);
`;

export function openDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

let depth = 0;
export function tx(db, fn) {
  if (depth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  depth++;
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    depth--;
  }
}
