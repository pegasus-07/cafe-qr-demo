import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { boot } from '../src/app.js';
import { createServer } from '../src/server.js';
import { seedDemo } from '../src/seed.js';
import { mockChannel } from '../src/notify.js';

async function setup(opts = {}) {
  const clock = { t: Date.UTC(2026, 10, 5, 8, 0, 0) };
  const whatsapp = mockChannel('whatsapp');
  const sms = mockChannel('sms');
  const app = boot({ env: { NODE_ENV: 'test' }, deps: { now: () => clock.t, whatsapp, sms } });
  seedDemo(app.service, app.db);
  const server = createServer(app, { env: { NODE_ENV: 'test' } });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function api(method, path, body, token) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    return { status: res.status, body: json };
  }
  const login = async (name, pin) => (await api('POST', '/api/staff/login', { cafe: 'demo', name, pin })).body.token;
  const tokens = { owner: await login('Owner', '111111'), cashier: await login('Cashier', '222222'), barista: await login('Barista', '333333') };
  const beat = () => api('POST', '/api/staff/heartbeat', {}, tokens.owner);
  await beat();
  const cafe = (await api('GET', '/api/cafes/demo')).body;
  const item = (name) => cafe.menu.find((m) => m.name === name);
  const latte = (qty = 1, options = {}) => ({ itemId: item('Latte').id, qty, options });
  const order = (extra = {}) => api('POST', '/api/cafes/demo/orders', { phone: '0300 1234567', lines: [latte()], ...extra });
  const pay = async (tok, provider, input = {}) => api('POST', `/api/orders/${tok}/pay`, { provider, ...input });
  const complete = (paymentId, outcome = 'success') => api('POST', `/api/sandbox/payments/${paymentId}/complete`, { outcome });
  const get = (tok) => api('GET', `/api/orders/${tok}`).then((r) => r.body);
  const staff = (role) => tokens[role];
  const webhook = async (provider, rawBody, signature) => {
    const res = await fetch(`${base}/api/webhooks/${provider}`, { method: 'POST', headers: { 'x-signature': signature }, body: rawBody });
    return { status: res.status, body: await res.json() };
  };
  const signed = (provider, payload) => { const raw = JSON.stringify(payload); return [raw, s_sign(provider, raw)]; };
  const s_sign = (provider, raw) => app.payments.get(provider).sign(raw);
  const payRow = (id) => app.db.prepare('SELECT * FROM payments WHERE id = ?').get(id);
  const close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  return { app, base, webhook, signed, payRow, api, clock, whatsapp, sms, tokens, beat, cafe, item, latte, order, pay, complete, get, staff, close };
}

test('menu is public and lists all payment methods', async () => {
  const s = await setup();
  const c = s.cafe;
  assert.equal(c.acceptingOrders, true);
  assert.deepEqual(c.paymentMethods.map((m) => m.id).sort(), ['card', 'easypaisa', 'jazzcash', 'raast']);
  assert.ok(c.menu.length >= 10);
  await s.close();
});

test('pay first: order does not reach the barista until paid, for every online provider', async () => {
  const s = await setup();
  const inputs = { raast: {}, jazzcash: { walletNumber: '03211234567' }, easypaisa: { walletNumber: '03451234567' }, card: {} };
  for (const [provider, input] of Object.entries(inputs)) {
    const o = (await s.order()).body;
    assert.equal(o.status, 'awaiting_payment');
    const early = await s.api('POST', `/api/staff/orders/${o.id}/advance`, { action: 'start' }, s.staff('barista'));
    assert.equal(early.status, 409, 'cannot start an unpaid order');
    const p = await s.pay(o.token, provider, input);
    assert.equal(p.status, 200, JSON.stringify(p.body));
    assert.ok(p.body.instructions.message);
    assert.equal(p.body.amount, o.total);
    assert.equal((await s.get(o.token)).status, 'awaiting_payment', 'still unpaid until the provider confirms');
    assert.equal((await s.complete(p.body.paymentId)).status, 200);
    const paid = await s.get(o.token);
    assert.equal(paid.status, 'received', provider);
    assert.equal(paid.due, 0);
    assert.ok(paid.estMins >= 4);
  }
  await s.app.notifier.idle();
  assert.equal(s.whatsapp.sent.length, 4, 'one WhatsApp "received" alert per order');
  await s.close();
});

test('prices are computed on the server, never trusted from the client', async () => {
  const s = await setup();
  // Latte 520 + oat 80 + extra shot 120 + large 60 = 780, x2 = 1560, +16% tax = 1810
  const res = await s.order({ lines: [{ itemId: s.item('Latte').id, qty: 2, options: { size: 'l', milk: 'oat', shot: 'extra' } }], total: 1, price: 1 });
  assert.equal(res.body.subtotal, 1560);
  assert.equal(res.body.tax, Math.round(1560 * 0.16));
  assert.equal(res.body.total, 1560 + 250);
  const bad = await s.order({ lines: [{ itemId: s.item('Latte').id, qty: 1, options: { size: 'xxl' } }] });
  assert.equal(bad.status, 400);
  const badQty = await s.order({ lines: [{ itemId: s.item('Latte').id, qty: 0 }] });
  assert.equal(badQty.status, 400);
  await s.close();
});

test('payment edge cases: bad wallet number, failure then retry, bad signature, duplicates, wrong amount', async () => {
  const s = await setup();
  const o = (await s.order()).body;
  assert.equal((await s.pay(o.token, 'jazzcash', { walletNumber: '12345' })).status, 400);
  const p1 = (await s.pay(o.token, 'easypaisa', { walletNumber: '03451234567' })).body;
  await s.complete(p1.paymentId, 'fail');
  assert.equal((await s.get(o.token)).status, 'awaiting_payment', 'failed payment leaves the order unpaid');

  const p2 = (await s.pay(o.token, 'raast')).body;
  const row = s.payRow(p2.paymentId);
  const ok = { providerRef: row.provider_ref, status: 'succeeded', amount: row.amount };
  assert.equal((await s.webhook('raast', JSON.stringify(ok), 'forged')).status, 401, 'forged signature rejected');
  assert.equal((await s.get(o.token)).status, 'awaiting_payment');

  const [wrongRaw, wrongSig] = s.signed('raast', { ...ok, amount: row.amount - 100 });
  assert.equal((await s.webhook('raast', wrongRaw, wrongSig)).status, 400, 'underpayment rejected');
  assert.equal((await s.get(o.token)).status, 'awaiting_payment');

  // the wrong-amount attempt burned that payment; start a fresh one
  const p3 = (await s.pay(o.token, 'raast')).body;
  const row3 = s.payRow(p3.paymentId);
  const [raw3, sig3] = s.signed('raast', { providerRef: row3.provider_ref, status: 'succeeded', amount: row3.amount });
  assert.equal((await s.webhook('raast', raw3, sig3)).status, 200);
  const dup = await s.webhook('raast', raw3, sig3);
  assert.equal(dup.status, 200);
  assert.equal(dup.body.duplicate, true);
  const after = await s.get(o.token);
  assert.equal(after.status, 'received');
  assert.equal(after.paid, o.total, 'duplicate webhook does not double-count');
  await s.close();
});

test('order lifecycle with WhatsApp alerts, and SMS fallback when WhatsApp fails', async () => {
  const s = await setup();
  const o = (await s.order({ lang: 'ur' })).body;
  const p = (await s.pay(o.token, 'raast')).body;
  await s.complete(p.paymentId);
  const adv = (action) => s.api('POST', `/api/staff/orders/${o.id}/advance`, { action }, s.staff('barista'));
  assert.equal((await adv('ready')).status, 409, 'must start before ready');
  assert.equal((await adv('start')).body.status, 'preparing');
  assert.equal((await adv('ready')).body.status, 'ready');
  await s.app.notifier.idle();
  const ready = s.whatsapp.sent.at(-1);
  assert.equal(ready.to, '+923001234567');
  assert.match(ready.body, /تیار/, 'Urdu customer gets an Urdu message');
  assert.equal((await adv('collect')).body.status, 'collected');

  // WhatsApp unreachable for this number -> SMS
  s.whatsapp.failFor.add('+923009999999');
  const o2 = (await s.order({ phone: '03009999999' })).body;
  await s.complete((await s.pay(o2.token, 'card')).body.paymentId);
  await s.app.notifier.idle();
  assert.equal(s.sms.sent.length, 1);
  assert.match(s.sms.sent[0].body, /received/);
  const log = s.app.db.prepare("SELECT channel, status FROM notifications WHERE order_id = ? ORDER BY id").all(o2.id);
  assert.deepEqual(log.map((l) => `${l.channel}:${l.status}`), ['whatsapp:failed', 'sms:sent']);
  await s.close();
});

test('pay at counter: only cashier/owner mark paid, and unpaid orders auto-cancel after 10 minutes', async () => {
  const s = await setup();
  const o = (await s.order({ payMethod: 'counter' })).body;
  assert.equal(o.status, 'awaiting_payment');
  assert.equal((await s.api('POST', `/api/staff/orders/${o.id}/mark-paid`, { method: 'cash' }, s.staff('barista'))).status, 403);
  const paid = await s.api('POST', `/api/staff/orders/${o.id}/mark-paid`, { method: 'cash' }, s.staff('cashier'));
  assert.equal(paid.body.status, 'received');

  const o2 = (await s.order({ payMethod: 'counter' })).body;
  s.clock.t += 9 * 60e3;
  assert.equal(s.app.service.sweep(), 0);
  s.clock.t += 2 * 60e3;
  assert.equal(s.app.service.sweep(), 1);
  assert.equal((await s.get(o2.token)).status, 'cancelled');
  await s.app.notifier.idle();
  assert.match(s.whatsapp.sent.at(-1).body, /not paid in time/);
  // the paid one is untouched
  assert.equal((await s.get(o.token)).status, 'received');
  await s.close();
});

test('customer can edit or cancel until preparing starts; refunds come back as credit and can be used', async () => {
  const s = await setup();
  const o = (await s.order({ lines: [s.latte(2)] })).body;
  await s.complete((await s.pay(o.token, 'jazzcash', { walletNumber: '03211234567' })).body.paymentId);

  // edit down: 1 latte, difference becomes credit
  const edited = await s.api('PUT', `/api/orders/${o.token}/lines`, { lines: [s.latte(1)] });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.total, 603);
  assert.equal(edited.body.paid, 603);
  const credit1 = (await s.api('GET', '/api/cafes/demo/credit?phone=03001234567')).body.credit;
  assert.equal(credit1, o.total - 603);
  // edit up needs more money -> refused for customers
  assert.equal((await s.api('PUT', `/api/orders/${o.token}/lines`, { lines: [s.latte(3)] })).body.error.code, 'needs_more_payment');

  const cancelled = await s.api('POST', `/api/orders/${o.token}/cancel`);
  assert.equal(cancelled.status, 200);
  const credit2 = (await s.api('GET', '/api/cafes/demo/credit?phone=03001234567')).body.credit;
  assert.equal(credit2, o.total, 'whole amount is back as credit');

  // use credit on the next order: fully covered -> goes straight to the queue
  const o2 = (await s.order({ useCredit: true })).body;
  assert.equal(o2.status, 'received');
  assert.equal((await s.api('GET', '/api/cafes/demo/credit?phone=03001234567')).body.credit, o.total - o2.total);

  // after preparing starts the customer is sent to the counter
  await s.api('POST', `/api/staff/orders/${o2.id}/advance`, { action: 'start' }, s.staff('barista'));
  const late = await s.api('POST', `/api/orders/${o2.token}/cancel`);
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'too_late');
  assert.equal((await s.api('PUT', `/api/orders/${o2.token}/lines`, { lines: [s.latte(1)] })).status, 409);
  await s.close();
});

test('credit covering part of an order leaves the rest to pay', async () => {
  const s = await setup();
  const first = (await s.order()).body;
  await s.complete((await s.pay(first.token, 'card')).body.paymentId);
  await s.api('POST', `/api/orders/${first.token}/cancel`);
  const credit = first.total;
  const big = (await s.order({ lines: [s.latte(3)], useCredit: true })).body;
  assert.equal(big.status, 'awaiting_payment');
  assert.equal(big.paid, credit);
  assert.equal(big.due, big.total - credit);
  const p = (await s.pay(big.token, 'raast')).body;
  assert.equal(p.amount, big.total - credit, 'only the remainder is charged');
  await s.complete(p.paymentId);
  assert.equal((await s.get(big.token)).status, 'received');
  await s.close();
});

test('staff cancel after preparing: refunds over Rs. 1,000 need the owner', async () => {
  const s = await setup();
  const o = (await s.order({ lines: [s.latte(3)] })).body; // 1810 with tax
  await s.complete((await s.pay(o.token, 'card')).body.paymentId);
  await s.api('POST', `/api/staff/orders/${o.id}/advance`, { action: 'start' }, s.staff('barista'));

  assert.equal((await s.api('POST', `/api/staff/orders/${o.id}/cancel`, { reason: 'wrong item' }, s.staff('barista'))).status, 403);
  assert.equal((await s.api('POST', `/api/staff/orders/${o.id}/cancel`, {}, s.staff('cashier'))).status, 400, 'reason is required');
  const c = await s.api('POST', `/api/staff/orders/${o.id}/cancel`, { reason: 'wrong item' }, s.staff('cashier'));
  assert.equal(c.body.order.status, 'cancelled', 'order stops immediately');
  assert.equal(c.body.refund.status, 'pending_approval');
  assert.equal((await s.api('GET', '/api/cafes/demo/credit?phone=03001234567')).body.credit, 0, 'no money moves until approved');

  assert.equal((await s.api('POST', `/api/staff/refunds/${c.body.refund.id}/approve`, {}, s.staff('cashier'))).status, 403);
  const approved = await s.api('POST', `/api/staff/refunds/${c.body.refund.id}/approve`, {}, s.staff('owner'));
  assert.equal(approved.body.status, 'done');
  assert.equal((await s.api('GET', '/api/cafes/demo/credit?phone=03001234567')).body.credit, o.total);
  assert.equal((await s.api('POST', `/api/staff/refunds/${c.body.refund.id}/approve`, {}, s.staff('owner'))).status, 409, 'cannot approve twice');

  // small refunds by the cashier go through at once
  const o2 = (await s.order()).body;
  await s.complete((await s.pay(o2.token, 'raast')).body.paymentId);
  const c2 = await s.api('POST', `/api/staff/orders/${o2.id}/cancel`, { reason: 'duplicate' }, s.staff('cashier'));
  assert.equal(c2.body.refund.status, 'done');
  await s.close();
});

test('cash orders are refunded in cash', async () => {
  const s = await setup();
  const o = (await s.order({ payMethod: 'counter' })).body;
  await s.api('POST', `/api/staff/orders/${o.id}/mark-paid`, { method: 'cash' }, s.staff('cashier'));
  const c = await s.api('POST', `/api/staff/orders/${o.id}/cancel`, { reason: 'changed mind' }, s.staff('cashier'));
  assert.equal(c.body.refund.method, 'cash');
  assert.equal(c.body.refund.status, 'done');
  // customer cancelling a cash order themselves -> cash waits at the counter
  const o2 = (await s.order({ payMethod: 'counter' })).body;
  await s.api('POST', `/api/staff/orders/${o2.id}/mark-paid`, { method: 'cash' }, s.staff('cashier'));
  await s.api('POST', `/api/orders/${o2.token}/cancel`);
  const due = (await s.api('GET', '/api/staff/refunds?status=due', null, s.staff('cashier'))).body.refunds;
  assert.equal(due.length, 1);
  assert.equal((await s.api('POST', `/api/staff/refunds/${due[0].id}/settle`, {}, s.staff('cashier'))).status, 200);
  assert.equal((await s.api('GET', '/api/staff/refunds?status=due', null, s.staff('cashier'))).body.refunds.length, 0);
  await s.close();
});

test('café status: busy adds minutes, closed pauses online orders, silent staff device means offline, counter keeps working', async () => {
  const s = await setup();
  const base = (await s.api('GET', '/api/cafes/demo')).body.waitMins;
  const busy = await s.api('PUT', '/api/staff/cafe/status', { status: 'busy', busyExtraMin: 15 }, s.staff('barista'));
  assert.equal(busy.body.status, 'busy');
  assert.equal(busy.body.waitMins, base + 15);
  assert.equal((await s.order()).status, 201, 'busy still takes orders');

  const closed = await s.api('PUT', '/api/staff/cafe/status', { status: 'closed', pauseMessage: 'Closed for prayer, back at 2:15' }, s.staff('cashier'));
  assert.equal(closed.body.acceptingOrders, false);
  const rejected = await s.order();
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.error.code, 'cafe_closed');
  assert.match(rejected.body.error.message, /prayer/);
  const walk = await s.api('POST', '/api/staff/orders', { lines: [s.latte()], payNow: 'cash' }, s.staff('cashier'));
  assert.equal(walk.status, 201, 'walk-ins still work at the counter');
  assert.equal(walk.body.status, 'received');

  await s.api('PUT', '/api/staff/cafe/status', { status: 'open' }, s.staff('cashier'));
  assert.equal((await s.order()).status, 201);
  s.clock.t += 60e3; // staff tablet stopped reporting -> likely internet outage at the café
  const off = await s.order();
  assert.equal(off.status, 409);
  assert.equal(off.body.error.code, 'cafe_offline');
  assert.equal((await s.api('GET', '/api/cafes/demo')).body.status, 'offline');
  await s.beat();
  assert.equal((await s.order()).status, 201, 'back online');
  await s.close();
});

test('late payment after the order expired is returned as credit', async () => {
  const s = await setup();
  const o = (await s.order()).body;
  const p = (await s.pay(o.token, 'jazzcash', { walletNumber: '03211234567' })).body;
  s.clock.t += 16 * 60e3;
  s.app.service.sweep();
  assert.equal((await s.get(o.token)).status, 'cancelled');
  assert.equal((await s.complete(p.paymentId)).status, 200);
  assert.equal((await s.get(o.token)).status, 'cancelled', 'does not resurrect the order');
  assert.equal((await s.api('GET', '/api/cafes/demo/credit?phone=03001234567')).body.credit, o.total);
  await s.close();
});

test('counter tools: find order, change with price difference, remake, remind', async () => {
  const s = await setup();
  const o = (await s.order()).body;
  await s.complete((await s.pay(o.token, 'card')).body.paymentId);
  const found = await s.api('GET', `/api/staff/orders/find?number=${encodeURIComponent(o.number.toLowerCase().replace('-', ''))}`, null, s.staff('cashier'));
  assert.equal(found.body.id, o.id);
  assert.equal((await s.api('GET', '/api/staff/orders/find?number=A-999', null, s.staff('cashier'))).status, 404);

  await s.api('POST', `/api/staff/orders/${o.id}/advance`, { action: 'start' }, s.staff('barista'));
  const bigger = { lines: [s.latte(2)] };
  const need = await s.api('PUT', `/api/staff/orders/${o.id}/lines`, bigger, s.staff('cashier'));
  assert.equal(need.status, 409);
  assert.equal(need.body.error.code, 'payment_required');
  const changed = await s.api('PUT', `/api/staff/orders/${o.id}/lines`, { ...bigger, collect: 'cash' }, s.staff('cashier'));
  assert.equal(changed.status, 200);
  assert.equal(changed.body.paid, changed.body.total);

  await s.api('POST', `/api/staff/orders/${o.id}/advance`, { action: 'ready' }, s.staff('barista'));
  assert.equal((await s.api('POST', `/api/staff/orders/${o.id}/remind`, {}, s.staff('barista'))).status, 200);
  const remade = await s.api('POST', `/api/staff/orders/${o.id}/remake`, { reason: 'too cold' }, s.staff('cashier'));
  assert.equal(remade.body.status, 'preparing');
  assert.equal(remade.body.remakes, 1);
  assert.equal((await s.api('POST', `/api/staff/orders/${o.id}/remind`, {}, s.staff('barista'))).status, 409, 'only ready orders get reminders');
  await s.close();
});

test('table service requires the table from the QR code', async () => {
  const s = await setup();
  await s.api('PUT', '/api/staff/cafe', { serviceMode: 'table' }, s.staff('owner'));
  assert.equal((await s.order()).body.error.code, 'table_required');
  const o = await s.order({ table: '7' });
  assert.equal(o.status, 201);
  assert.equal(o.body.table, '7');
  await s.complete((await s.pay(o.body.token, 'raast')).body.paymentId);
  await s.api('POST', `/api/staff/orders/${o.body.id}/advance`, { action: 'start' }, s.staff('barista'));
  await s.api('POST', `/api/staff/orders/${o.body.id}/advance`, { action: 'ready' }, s.staff('barista'));
  await s.app.notifier.idle();
  assert.match(s.whatsapp.sent.at(-1).body, /Table 7/);
  await s.close();
});

test('roles, sold-out items, menu editing and tracking several orders', async () => {
  const s = await setup();
  assert.equal((await s.api('GET', '/api/staff/audit', null, s.staff('barista'))).status, 403);
  assert.equal((await s.api('GET', '/api/staff/orders')).status, 401);
  assert.equal((await s.api('GET', '/api/staff/summary', null, s.staff('cashier'))).status, 403);

  const latteId = s.item('Latte').id;
  assert.equal((await s.api('PUT', `/api/staff/menu/${latteId}/available`, { available: false }, s.staff('cashier'))).status, 403);
  assert.equal((await s.api('PUT', `/api/staff/menu/${latteId}/available`, { available: false }, s.staff('barista'))).status, 200);
  const sold = await s.order();
  assert.equal(sold.status, 409);
  assert.equal(sold.body.error.code, 'item_unavailable');
  await s.api('PUT', `/api/staff/menu/${latteId}/available`, { available: true }, s.staff('barista'));

  const saved = await s.api('PUT', `/api/staff/menu/${latteId}`, { basePrice: 600 }, s.staff('owner'));
  assert.equal(saved.status, 200);
  assert.equal((await s.order()).body.subtotal, 600);
  const added = await s.api('POST', '/api/staff/menu', { category: 'Bites', name: 'Cookie', basePrice: 150 }, s.staff('owner'));
  assert.equal(added.status, 201);
  assert.equal((await s.api('POST', '/api/staff/menu', { category: 'Bites', name: 'Bad', basePrice: -5 }, s.staff('owner'))).status, 400);

  const a = (await s.order()).body;
  const b = (await s.order()).body;
  const tracked = (await s.api('GET', `/api/orders?tokens=${a.token},${b.token},nonsense`)).body.orders;
  assert.equal(tracked.length, 2, 'tracking bar can load several orders, ignoring junk tokens');
  assert.ok(!('phone' in tracked[0]), 'customer view never exposes the full phone number');

  const audit = (await s.api('GET', '/api/staff/audit', null, s.staff('owner'))).body.entries;
  assert.ok(audit.some((e) => /sold out/.test(e.text)));
  const summary = (await s.api('GET', '/api/staff/summary', null, s.staff('owner'))).body;
  assert.equal(typeof summary.revenue, 'number');
  await s.close();
});

test('staff login: wrong PIN is refused and repeated failures lock out', async () => {
  const s = await setup();
  assert.equal((await s.api('POST', '/api/staff/login', { cafe: 'demo', name: 'Owner', pin: '000000' })).status, 401);
  for (let i = 0; i < 4; i++) await s.api('POST', '/api/staff/login', { cafe: 'demo', name: 'Owner', pin: '000000' });
  const locked = await s.api('POST', '/api/staff/login', { cafe: 'demo', name: 'Owner', pin: '111111' });
  assert.equal(locked.status, 429, 'even the right PIN is blocked during lockout');
  await s.close();
});

test('live updates: customers get a push when their order changes', async () => {
  const s = await setup();
  const o = (await s.order({ payMethod: 'counter' })).body;
  const res = await fetch(`${s.base}/api/orders/${o.token}/events`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  await reader.read(); // retry preamble
  await s.api('POST', `/api/staff/orders/${o.id}/mark-paid`, { method: 'cash' }, s.staff('cashier'));
  const { value } = await reader.read();
  assert.match(dec.decode(value), /"status":"received"/);
  await reader.cancel();
  await s.close();
});

test('the customer app and dashboard pages are served by the backend', async () => {
  const s = await setup();
  for (const p of ['/c/demo', '/o/sometoken', '/dash', '/staff']) {
    const r = await fetch(s.base + p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type'), /text\/html/);
  }
  assert.equal((await fetch(s.base + '/common.js')).status, 200);
  assert.notEqual((await fetch(s.base + '/%2e%2e/src/service.js')).status, 200, 'source files are not exposed');
  assert.notEqual((await fetch(s.base + '/src/service.js')).status, 200);
  await s.close();
});

test('demo mode: reset clears orders, sandbox stays on, inbox shows alerts, ribbon is injected', async () => {
  const clock = { t: Date.UTC(2026, 10, 5, 8, 0, 0) };
  const app = boot({ env: { DEMO_MODE: '1' }, deps: { now: () => clock.t } });
  seedDemo(app.service, app.db, { demo: true });
  const server = createServer(app, { env: { DEMO_MODE: '1', NODE_ENV: 'production' } });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (m, p, b, t) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(t ? { authorization: 'Bearer ' + t } : {}) }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json() }; };
  const owner = (await call('POST', '/api/staff/login', { cafe: 'demo', name: 'Owner', pin: '111111' })).body.token;
  const cafe = (await call('GET', '/api/cafes/demo')).body;
  assert.equal(cafe.acceptingOrders, true, 'demo café is online without any tablet signed in');
  assert.equal((await call('GET', '/api/config')).body.demo, true);
  const o = (await call('POST', '/api/cafes/demo/orders', { phone: '03001234567', lines: [{ itemId: cafe.menu[0].id, qty: 1 }] })).body;
  const p = (await call('POST', `/api/orders/${o.token}/pay`, { provider: 'raast' })).body;
  assert.equal((await call('POST', `/api/sandbox/payments/${p.paymentId}/complete`, { outcome: 'success' })).status, 200, 'sandbox works in demo even with NODE_ENV=production');
  await app.notifier.idle();
  assert.ok((await call('GET', '/api/demo/messages')).body.messages.length >= 1);
  const page = await (await fetch(base + '/c/demo')).text();
  assert.match(page, /DEMO · sandbox payments/);
  assert.equal((await call('POST', '/api/demo/reset', {})).status, 401, 'reset needs a signed-in owner');
  assert.equal((await call('POST', '/api/demo/reset', {}, owner)).status, 200);
  assert.equal((await call('GET', '/api/staff/orders', null, owner)).body.orders.length, 0);
  assert.equal((await call('GET', '/api/demo/messages')).body.messages.length, 0);
  const again = (await call('POST', '/api/cafes/demo/orders', { phone: '03001234567', lines: [{ itemId: cafe.menu[0].id, qty: 1 }] })).body;
  assert.equal(again.number, 'A-1', 'numbering restarts');
  server.closeAllConnections?.(); await new Promise((r) => server.close(r));

  // without demo mode none of this exists
  const s = await setup();
  assert.equal((await s.api('GET', '/api/demo/messages')).status, 404);
  assert.equal((await fetch(s.base + '/c/demo').then((r) => r.text())).includes('DEMO ·'), false);
  await s.close();
});
