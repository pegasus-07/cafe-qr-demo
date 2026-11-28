import crypto from 'node:crypto';
import { tx } from './db.js';
import { E, normalizePhone } from './errors.js';
import { PROVIDER_META } from './payments/index.js';

const DEFAULTS = {
  pendingCounterMs: 10 * 60e3,   // unpaid pay-at-counter orders auto-cancel after 10 min
  pendingOnlineMs: 15 * 60e3,    // unpaid online-payment orders auto-cancel after 15 min
  heartbeatStaleMs: 45e3,        // no staff-device heartbeat for this long => café treated as offline
  refundApprovalLimit: 1000,     // refunds above this (Rs.) need the owner, unless the owner does it
  sessionMs: 12 * 3600e3,
};
const ACTIVE = ['awaiting_payment', 'received', 'preparing', 'ready'];
const COUNTER_METHODS = ['cash', 'card', 'other'];
const STAFF_ALL = ['barista', 'cashier', 'owner'];
const COUNTER_ROLES = ['cashier', 'owner'];

export function createService({ db, payments, notifier, bus, now = Date.now, config = {} }) {
  const cfg = { ...DEFAULTS, ...config };
  const q = (sql) => db.prepare(sql);
  const json = (v) => JSON.stringify(v);

  // ---------- small helpers ----------
  const cafeBySlug = (slug) => {
    const c = q('SELECT * FROM cafes WHERE slug = ?').get(String(slug));
    if (!c) throw E(404, 'cafe_not_found', 'Café not found.');
    return c;
  };
  const cafeById = (id) => q('SELECT * FROM cafes WHERE id = ?').get(id);
  const orderById = (id) => q('SELECT * FROM orders WHERE id = ?').get(id);
  const audit = (cafeId, actorText, text) => q('INSERT INTO audit (cafe_id, at, actor, text) VALUES (?,?,?,?)').run(cafeId, now(), actorText, text);
  const actorText = (a) => `${a.name} (${a.role})`;
  const need = (actor, roles) => {
    if (!roles.includes(actor.role)) throw E(403, 'forbidden', `Your role (${actor.role}) cannot do this.`);
  };

  function effectiveStatus(c) {
    if (c.status === 'closed') return 'closed';
    if (c.status === 'offline') return 'offline';
    if (c.heartbeat_required && (!c.last_heartbeat || now() - c.last_heartbeat > cfg.heartbeatStaleMs)) return 'offline';
    return c.status; // open | busy
  }
  function estimate(c) {
    const queue = q("SELECT COUNT(*) n FROM orders WHERE cafe_id = ? AND status IN ('received','preparing')").get(c.id).n;
    const base = 4 + Math.ceil(queue * 1.5);
    return base + (effectiveStatus(c) === 'busy' ? c.busy_extra_min : 0);
  }
  const emitOrder = (o) => {
    bus.emit(`cafe:${o.cafe_id}`, { type: 'order', id: o.id, number: o.number, status: o.status });
    bus.emit(`order:${o.token}`, { type: 'order', status: o.status });
  };
  const emitPublic = (cafeId) => {
    bus.emit(`pub:${cafeId}`, { type: 'status' });
    bus.emit(`cafe:${cafeId}`, { type: 'status' });
  };

  // ---------- money ----------
  const netPaid = (orderId) => q("SELECT COALESCE(SUM(amount - refunded_amount),0) v FROM payments WHERE order_id = ? AND status = 'succeeded'").get(orderId).v;
  const creditBalance = (cafeId, phone) => (phone ? q('SELECT COALESCE(SUM(delta),0) v FROM credit_entries WHERE cafe_id = ? AND phone = ?').get(cafeId, phone).v : 0);
  const addCredit = (cafeId, phone, delta, reason, orderId) => q('INSERT INTO credit_entries (cafe_id, phone, delta, reason, order_id, at) VALUES (?,?,?,?,?,?)').run(cafeId, phone, delta, reason, orderId ?? null, now());
  function addPayment(orderId, provider, amount, status, ref = null, instructions = null) {
    const t = now();
    const r = q('INSERT INTO payments (order_id, provider, status, amount, provider_ref, instructions, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)').run(orderId, provider, status, amount, ref, instructions ? json(instructions) : null, t, t);
    return Number(r.lastInsertRowid);
  }

  // Spread a refund over succeeded payments, newest first. Returns [{payment, amt}]
  function allocateRefund(orderId, amount) {
    const rows = q("SELECT * FROM payments WHERE order_id = ? AND status = 'succeeded' AND amount - refunded_amount > 0 ORDER BY id DESC").all(orderId);
    let left = amount;
    const out = [];
    for (const p of rows) {
      if (left <= 0) break;
      const amt = Math.min(left, p.amount - p.refunded_amount);
      q('UPDATE payments SET refunded_amount = refunded_amount + ?, updated_at = ? WHERE id = ?').run(amt, now(), p.id);
      out.push({ payment: p, amt });
      left -= amt;
    }
    if (left > 0) throw E(409, 'refund_exceeds_paid', 'Refund is larger than what was paid.');
    return out;
  }
  const refundMethodFor = (orderId) => {
    const rows = q("SELECT provider FROM payments WHERE order_id = ? AND status = 'succeeded' AND amount - refunded_amount > 0").all(orderId);
    return rows.length && rows.every((r) => r.provider === 'counter_cash') ? 'cash' : 'credit';
  };

  // credit needs a phone number to attach to; without one, fall back to cash
  const methodFor = (order) => {
    const m = refundMethodFor(order.id);
    return m === 'credit' && !order.phone ? 'cash' : m;
  };

  // Creates a refund row. Credit refunds are instant. Cash refunds are 'done' if staff hand the cash over
  // now (immediate) or 'due' if the customer must collect at the counter. Large staff refunds wait for the owner.
  function createRefund(order, amount, { method, by, reason, needsApproval = false, immediate = false }) {
    if (amount <= 0) return null;
    const t = now();
    const status = needsApproval ? 'pending_approval' : 'new';
    const id = Number(q('INSERT INTO refunds (cafe_id, order_id, amount, method, status, reason, requested_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(order.cafe_id, order.id, amount, method, status, reason ?? null, by, t, t).lastInsertRowid);
    if (!needsApproval) finalizeRefund(id, by, immediate);
    return q('SELECT * FROM refunds WHERE id = ?').get(id);
  }
  function finalizeRefund(refundId, by, immediate = true) {
    const r = q('SELECT * FROM refunds WHERE id = ?').get(refundId);
    const order = orderById(r.order_id);
    const alloc = allocateRefund(r.order_id, r.amount);
    let status = 'done';
    if (r.method === 'credit') {
      if (!order.phone) throw E(409, 'no_phone_for_credit', 'Credit needs the customer’s phone number. Refund by cash instead.');
      addCredit(order.cafe_id, order.phone, r.amount, 'refund', order.id);
    } else if (r.method === 'original') {
      for (const { payment, amt } of alloc) {
        if (PROVIDER_META[payment.provider]) payments.get(payment.provider).refund({ payment, amount: amt });
        else if (payment.provider === 'credit') addCredit(order.cafe_id, order.phone, amt, 'refund', order.id);
        else status = 'due';
      }
    } else if (!immediate) status = 'due';
    q('UPDATE refunds SET status = ?, decided_by = COALESCE(decided_by, ?), updated_at = ? WHERE id = ?').run(status, by, now(), refundId);
    audit(order.cafe_id, by, `Refund of Rs. ${r.amount} for ${order.number} (${r.method}, ${status})`);
    if (r.method === 'credit') notifier.send(order, 'refund_credit', { credit: r.amount, cafe: cafeById(order.cafe_id).name });
  }
  const needsApproval = (role, amount) => role !== 'owner' && amount > cfg.refundApprovalLimit;

  // ---------- pricing ----------
  function priceLines(cafe, raw) {
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 30) throw E(400, 'invalid_lines', 'Add at least one item.');
    const lines = [];
    let subtotal = 0;
    for (const r of raw) {
      if (!r || !Number.isInteger(r.qty) || r.qty < 1 || r.qty > 20) throw E(400, 'invalid_qty', 'Quantity must be between 1 and 20.');
      const item = q('SELECT * FROM menu_items WHERE id = ? AND cafe_id = ?').get(r.itemId, cafe.id);
      if (!item) throw E(400, 'unknown_item', 'That item is not on the menu.');
      if (!item.available) throw E(409, 'item_unavailable', `${item.name} is sold out right now.`, { itemId: item.id });
      const groups = JSON.parse(item.options);
      const given = r.options && typeof r.options === 'object' ? r.options : {};
      for (const k of Object.keys(given)) if (!groups.some((g) => g.key === k)) throw E(400, 'invalid_option', `Unknown option “${k}” for ${item.name}.`);
      const chosen = {};
      const labels = [];
      let unit = item.base_price;
      for (const g of groups) {
        let key = given[g.key];
        if (key === undefined || key === null || key === '') {
          const d = g.choices.find((c) => c.default);
          if (d) key = d.key;
          else if (g.required) throw E(400, 'missing_option', `Choose ${g.label} for ${item.name}.`);
          else continue;
        }
        const ch = g.choices.find((c) => c.key === key);
        if (!ch) throw E(400, 'invalid_option', `Invalid ${g.label} for ${item.name}.`);
        chosen[g.key] = ch.key;
        unit += ch.delta || 0;
        labels.push({ en: ch.label, ur: ch.label_ur ?? null });
      }
      if (unit < 0) throw E(400, 'invalid_price', 'Invalid price.');
      subtotal += unit * r.qty;
      lines.push({ item, chosen, labels, unit, qty: r.qty });
    }
    return { lines, subtotal };
  }
  const insertLines = (orderId, lines) => {
    const ins = q('INSERT INTO order_lines (order_id, item_id, name, name_ur, options, option_labels, unit_price, qty) VALUES (?,?,?,?,?,?,?,?)');
    for (const l of lines) ins.run(orderId, l.item.id, l.item.name, l.item.name_ur, json(l.chosen), json(l.labels), l.unit, l.qty);
  };
  const totals = (cafe, subtotal) => {
    const tax = Math.round(subtotal * cafe.tax_rate);
    return { subtotal, tax, total: subtotal + tax };
  };

  // ---------- views ----------
  function orderView(o, { staff = false } = {}) {
    const lines = q('SELECT * FROM order_lines WHERE order_id = ? ORDER BY id').all(o.id).map((l) => ({
      itemId: l.item_id, name: l.name, nameUr: l.name_ur, options: JSON.parse(l.options), optionLabels: JSON.parse(l.option_labels), unitPrice: l.unit_price, qty: l.qty,
    }));
    const paid = netPaid(o.id);
    const pend = q("SELECT * FROM payments WHERE order_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1").get(o.id);
    const refunds = q('SELECT id, amount, method, status, reason, created_at FROM refunds WHERE order_id = ? ORDER BY id').all(o.id);
    const v = {
      cafeSlug: cafeById(o.cafe_id).slug,
      id: o.id, number: o.number, status: o.status, payMethod: o.pay_method, table: o.table_no, name: o.name, lang: o.lang,
      subtotal: o.subtotal, tax: o.tax, total: o.total, paid, due: o.status === 'cancelled' ? 0 : Math.max(0, o.total - paid),
      estMins: o.est_mins, etaAt: o.paid_at && o.est_mins ? o.paid_at + o.est_mins * 60e3 : null, remakes: o.remakes,
      cancelReason: o.cancel_reason, createdAt: o.created_at, expiresAt: o.expires_at, paidAt: o.paid_at, preparingAt: o.preparing_at,
      readyAt: o.ready_at, collectedAt: o.collected_at, remindedAt: o.reminded_at, lines, refunds,
      // customers can edit/cancel on their own until the barista starts preparing
      customerCanEdit: ['awaiting_payment', 'received'].includes(o.status),
      pendingPayment: pend ? { id: pend.id, provider: pend.provider, amount: pend.amount, instructions: pend.instructions ? JSON.parse(pend.instructions) : null } : null,
    };
    if (staff) { v.phone = o.phone; v.token = o.token; v.cafeId = o.cafe_id; v.cancelledAt = o.cancelled_at; }
    else { v.token = o.token; v.phoneMasked = o.phone ? o.phone.slice(0, 5) + ' ••• ' + o.phone.slice(-3) : null; }
    return v;
  }
  function cafeView(c) {
    const status = effectiveStatus(c);
    const menu = q('SELECT * FROM menu_items WHERE cafe_id = ? ORDER BY sort, id').all(c.id).map((i) => ({
      id: i.id, category: i.category, name: i.name, nameUr: i.name_ur, description: i.description, descriptionUr: i.description_ur,
      basePrice: i.base_price, available: Boolean(i.available), options: JSON.parse(i.options),
    }));
    return {
      name: c.name, tagline: c.tagline, wifi: c.wifi_ssid ? { ssid: c.wifi_ssid, password: c.wifi_password } : null, slug: c.slug, serviceMode: c.service_mode, taxRate: c.tax_rate, status, busyExtraMin: c.busy_extra_min,
      pauseMessage: status === 'open' || status === 'busy' ? null : c.pause_message,
      acceptingOrders: status === 'open' || status === 'busy',
      waitMins: estimate(c), counterPayment: true, paymentMethods: payments.enabledFor(c).map(({ id, label, label_ur, kind, mode }) => ({ id, label, labelUr: label_ur, kind, mode })), menu,
    };
  }

  // ---------- order creation & settling ----------
  function nextNumber(cafe) {
    const day = new Date(now() + 5 * 3600e3).toISOString().slice(0, 10); // Pakistan day
    const fresh = cafeById(cafe.id);
    const seq = fresh.order_day === day ? fresh.order_seq + 1 : 1;
    q('UPDATE cafes SET order_day = ?, order_seq = ? WHERE id = ?').run(day, seq, cafe.id);
    return `${cafe.order_prefix}-${seq}`;
  }

  function createOrderRow(cafe, { lines, subtotal }, { payMethod, phone, name, lang, table }) {
    const t = totals(cafe, subtotal);
    const token = crypto.randomBytes(16).toString('base64url');
    const ttl = payMethod === 'counter' ? cfg.pendingCounterMs : cfg.pendingOnlineMs;
    const id = Number(q('INSERT INTO orders (cafe_id, number, token, status, pay_method, phone, name, lang, table_no, subtotal, tax, total, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(cafe.id, nextNumber(cafe), token, 'awaiting_payment', payMethod, phone, name, lang, table, t.subtotal, t.tax, t.total, now(), now() + ttl).lastInsertRowid);
    insertLines(id, lines);
    return orderById(id);
  }

  // Order is fully paid -> it enters the barista queue
  function settle(order, by) {
    const c = cafeById(order.cafe_id);
    const mins = estimate(c);
    q("UPDATE orders SET status = 'received', paid_at = ?, est_mins = ?, expires_at = NULL WHERE id = ?").run(now(), mins, order.id);
    q("UPDATE payments SET status = 'expired', updated_at = ? WHERE order_id = ? AND status = 'pending'").run(now(), order.id);
    const o = orderById(order.id);
    audit(o.cafe_id, by, `${o.number} paid, estimated ${mins} min`);
    notifier.send(o, 'received', { cafe: c.name, mins });
    emitOrder(o);
    return o;
  }

  function createOrder(slug, input, { bypassStatus = false, staffActor = null } = {}) {
    const cafe = cafeBySlug(slug);
    const status = effectiveStatus(cafe);
    if (!bypassStatus && (status === 'closed' || status === 'offline')) {
      throw E(409, status === 'closed' ? 'cafe_closed' : 'cafe_offline', cafe.pause_message || (status === 'closed' ? 'Online ordering is paused. Please order at the counter.' : 'Online ordering is unavailable right now. Please order at the counter.'), { status });
    }
    const phone = input.phone ? normalizePhone(input.phone) : null;
    if (input.phone && !phone) throw E(400, 'invalid_phone', 'Enter a valid mobile number (03XX XXXXXXX).');
    if (!phone && !staffActor) throw E(400, 'phone_required', 'We need your mobile number to send the “ready” alert.');
    const lang = input.lang === 'ur' ? 'ur' : 'en';
    const name = input.name ? String(input.name).trim().slice(0, 40) : null;
    const payMethod = input.payMethod === 'counter' ? 'counter' : 'online';
    let table = null;
    if (cafe.service_mode === 'table' && !staffActor) {
      table = String(input.table ?? '').trim();
      if (!/^[A-Za-z0-9]{1,6}$/.test(table)) throw E(400, 'table_required', 'Scan the QR code on your table so we know where to bring your order.');
    }
    const priced = priceLines(cafe, input.lines);
    return tx(db, () => {
      if (phone && !staffActor) {
        const open = q("SELECT COUNT(*) n FROM orders WHERE cafe_id = ? AND phone = ? AND status = 'awaiting_payment'").get(cafe.id, phone).n;
        if (open >= 3) throw E(429, 'too_many_unpaid', 'You have several unpaid orders. Please pay or cancel them first.');
      }
      let o = createOrderRow(cafe, priced, { payMethod, phone, name, lang, table });
      const by = staffActor ? actorText(staffActor) : 'customer';
      audit(cafe.id, by, `${o.number} created (${payMethod}), Rs. ${o.total}`);
      if (input.useCredit && phone) {
        const amt = Math.min(creditBalance(cafe.id, phone), o.total);
        if (amt > 0) {
          addPayment(o.id, 'credit', amt, 'succeeded');
          addCredit(cafe.id, phone, -amt, 'used', o.id);
          audit(cafe.id, by, `${o.number}: Rs. ${amt} credit applied`);
          if (amt >= o.total) o = settle(o, by);
        }
      }
      emitOrder(o);
      return orderView(o, { staff: Boolean(staffActor) });
    });
  }

  const orderByToken = (token) => {
    const o = q('SELECT * FROM orders WHERE token = ?').get(String(token));
    if (!o) throw E(404, 'order_not_found', 'Order not found.');
    return o;
  };

  // Customer starts an online payment for the amount still due
  function startPayment(token, providerId, input = {}) {
    const order = orderByToken(token);
    if (order.status !== 'awaiting_payment') throw E(409, 'not_payable', 'This order is not waiting for payment.');
    const cafe = cafeById(order.cafe_id);
    const st = effectiveStatus(cafe);
    if (st === 'closed' || st === 'offline') throw E(409, 'cafe_' + st, 'Online payment is unavailable right now. Please pay at the counter.');
    if (!payments.enabledFor(cafe).some((m) => m.id === providerId)) throw E(400, 'method_not_enabled', 'That payment method is not available at this café.');
    const provider = payments.get(providerId);
    return tx(db, () => {
      const due = order.total - netPaid(order.id);
      if (due <= 0) throw E(409, 'nothing_due', 'Nothing left to pay.');
      q("UPDATE payments SET status = 'expired', updated_at = ? WHERE order_id = ? AND status = 'pending'").run(now(), order.id);
      const pid = addPayment(order.id, providerId, due, 'pending');
      const payment = q('SELECT * FROM payments WHERE id = ?').get(pid);
      const { providerRef, instructions } = provider.init({ payment, order, input });
      q('UPDATE payments SET provider_ref = ?, instructions = ?, updated_at = ? WHERE id = ?').run(providerRef, json(instructions), now(), pid);
      q('UPDATE orders SET pay_method = ?, expires_at = ? WHERE id = ?').run('online', now() + cfg.pendingOnlineMs, order.id);
      return { paymentId: pid, provider: providerId, amount: due, instructions };
    });
  }

  // Signed callback from a payment provider (idempotent)
  function handleWebhook(providerId, rawBody, signature) {
    const evt = payments.get(providerId).verifyWebhook(rawBody, signature);
    if (!evt) throw E(401, 'bad_signature', 'Invalid webhook signature.');
    return tx(db, () => {
      const p = q('SELECT * FROM payments WHERE provider = ? AND provider_ref = ?').get(providerId, evt.providerRef);
      if (!p) throw E(404, 'payment_not_found', 'Unknown payment.');
      if (p.status === 'succeeded' || p.status === 'failed') return { ok: true, duplicate: true };
      const order = orderById(p.order_id);
      if (evt.status === 'failed') {
        q("UPDATE payments SET status = 'failed', updated_at = ? WHERE id = ?").run(now(), p.id);
        audit(order.cafe_id, providerId, `Payment failed for ${order.number}`);
        emitOrder(order);
        return { ok: true };
      }
      if (evt.amount !== p.amount) {
        q("UPDATE payments SET status = 'failed', updated_at = ? WHERE id = ?").run(now(), p.id);
        audit(order.cafe_id, providerId, `Amount mismatch on ${order.number}: expected ${p.amount}, got ${evt.amount}`);
        throw E(400, 'amount_mismatch', 'Paid amount does not match.');
      }
      // pending payments that were already expired by us can still succeed at the bank; handle all cases
      q("UPDATE payments SET status = 'succeeded', updated_at = ? WHERE id = ?").run(now(), p.id);
      if (order.status === 'awaiting_payment' && order.total - netPaid(order.id) <= 0) settle(order, providerId);
      else if (order.status === 'awaiting_payment') { audit(order.cafe_id, providerId, `Partial payment on ${order.number}`); emitOrder(order); }
      else {
        // too late (cancelled/expired) or already paid another way -> give it back as credit
        const alloc = (q('SELECT * FROM payments WHERE id = ?').get(p.id));
        if (order.phone) {
          q('UPDATE payments SET refunded_amount = amount WHERE id = ?').run(p.id);
          addCredit(order.cafe_id, order.phone, alloc.amount, 'refund', order.id);
          q('INSERT INTO refunds (cafe_id, order_id, amount, method, status, reason, requested_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(order.cafe_id, order.id, alloc.amount, 'credit', 'done', 'late or duplicate payment', 'system', now(), now());
          audit(order.cafe_id, providerId, `Late/duplicate payment on ${order.number}: Rs. ${alloc.amount} returned as credit`);
          notifier.send(order, 'refund_credit', { credit: alloc.amount, cafe: cafeById(order.cafe_id).name });
        } else audit(order.cafe_id, providerId, `ATTENTION: late payment of Rs. ${alloc.amount} on ${order.number} with no phone — refund manually`);
        emitOrder(order);
      }
      return { ok: true };
    });
  }

  // Sandbox only: pretend to be the provider and call our own webhook
  function sandboxComplete(paymentId, outcome) {
    const p = q('SELECT * FROM payments WHERE id = ?').get(paymentId);
    if (!p) throw E(404, 'payment_not_found', 'Unknown payment.');
    const provider = payments.get(p.provider);
    if (provider.mode !== 'sandbox') throw E(403, 'not_sandbox', 'Only sandbox payments can be simulated.');
    const body = json({ providerRef: p.provider_ref, status: outcome === 'fail' ? 'failed' : 'succeeded', amount: p.amount });
    return handleWebhook(p.provider, body, provider.sign(body));
  }

  // ---------- cancel / edit ----------
  function cancelCore(order, { reason, by, role, customer = false, template }) {
    const net = netPaid(order.id);
    q("UPDATE orders SET status = 'cancelled', cancelled_at = ?, cancel_reason = ?, expires_at = NULL WHERE id = ?").run(now(), reason, order.id);
    q("UPDATE payments SET status = 'expired', updated_at = ? WHERE order_id = ? AND status = 'pending'").run(now(), order.id);
    let refund = null;
    if (net > 0) {
      refund = createRefund(order, net, { method: methodFor(order), by, reason, needsApproval: !customer && needsApproval(role, net), immediate: !customer });
    }
    const o = orderById(order.id);
    audit(o.cafe_id, by, `${o.number} cancelled (${reason})`);
    const credited = refund && refund.method === 'credit' && refund.status === 'done' ? net : 0;
    notifier.send(o, template || (net === 0 ? 'cancelled' : 'cancelled'), { credit: credited });
    emitOrder(o);
    return { order: o, refund };
  }

  function customerCancel(token) {
    const order = orderByToken(token);
    if (!['awaiting_payment', 'received'].includes(order.status)) {
      throw E(409, 'too_late', order.status === 'cancelled' ? 'This order is already cancelled.' : 'Preparation has started. Please ask at the counter to change or cancel.', { status: order.status });
    }
    return tx(db, () => {
      const { order: o, refund } = cancelCore(order, { reason: 'cancelled by customer', by: 'customer', role: 'customer', customer: true });
      return { order: orderView(o), refund };
    });
  }

  // Re-price an order with new lines. Used by the customer (edit) and the counter (change).
  function repriceCore(order, rawLines, { by, role, customer, collect }) {
    const cafe = cafeById(order.cafe_id);
    const priced = priceLines(cafe, rawLines);
    const t = totals(cafe, priced.subtotal);
    const net = netPaid(order.id);
    const awaiting = order.status === 'awaiting_payment';
    const deficit = t.total - net;
    if (!awaiting && deficit > 0) {
      if (customer) throw E(409, 'needs_more_payment', `The new total is Rs. ${deficit} more than you paid. Please place a new order for the extra items, or ask at the counter.`, { deficit });
      if (!COUNTER_METHODS.includes(collect)) throw E(409, 'payment_required', `Collect Rs. ${deficit} more from the customer (cash, card or other).`, { deficit });
      addPayment(order.id, 'counter_' + collect, deficit, 'succeeded');
    }
    q('DELETE FROM order_lines WHERE order_id = ?').run(order.id);
    insertLines(order.id, priced.lines);
    q('UPDATE orders SET subtotal = ?, tax = ?, total = ? WHERE id = ?').run(t.subtotal, t.tax, t.total, order.id);
    if (awaiting) q("UPDATE payments SET status = 'expired', updated_at = ? WHERE order_id = ? AND status = 'pending'").run(now(), order.id);
    const surplus = net - t.total;
    if (surplus > 0) {
      createRefund(order, surplus, { method: methodFor(order), by, reason: 'order changed', needsApproval: !customer && needsApproval(role, surplus), immediate: !customer });
    }
    let o = orderById(order.id);
    audit(o.cafe_id, by, `${o.number} changed: total Rs. ${order.total} -> Rs. ${t.total}`);
    if (awaiting && t.total - netPaid(o.id) <= 0) o = settle(o, by);
    else emitOrder(o);
    return o;
  }
  function customerEdit(token, rawLines) {
    const order = orderByToken(token);
    if (!['awaiting_payment', 'received'].includes(order.status)) throw E(409, 'too_late', 'Preparation has started. Please ask at the counter to change your order.', { status: order.status });
    return tx(db, () => orderView(repriceCore(order, rawLines, { by: 'customer', role: 'customer', customer: true })));
  }

  function sweep() {
    const rows = q("SELECT * FROM orders WHERE status = 'awaiting_payment' AND expires_at IS NOT NULL AND expires_at < ?").all(now());
    for (const order of rows) tx(db, () => cancelCore(order, { reason: 'expired (not paid in time)', by: 'system', role: 'owner', customer: true, template: netPaid(order.id) > 0 ? 'cancelled' : 'expired' }));
    return rows.length;
  }

  // ---------- staff: sessions ----------
  const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
  function createStaff(cafeId, name, role, pin) {
    if (!/^\d{6}$/.test(String(pin))) throw E(400, 'invalid_pin', 'PIN must be 6 digits.');
    if (!STAFF_ALL.includes(role)) throw E(400, 'invalid_role', 'Role must be barista, cashier or owner.');
    const salt = crypto.randomBytes(8).toString('hex');
    try {
      q('INSERT INTO staff (cafe_id, name, role, pin_salt, pin_hash) VALUES (?,?,?,?,?)').run(cafeId, String(name).trim(), role, salt, hashPin(pin, salt));
    } catch { throw E(409, 'staff_exists', 'A staff member with that name already exists.'); }
  }
  function login(slug, name, pin) {
    const cafe = cafeBySlug(slug);
    const s = q('SELECT * FROM staff WHERE cafe_id = ? AND lower(name) = lower(?)').get(cafe.id, String(name ?? '').trim());
    const ok = s && crypto.timingSafeEqual(Buffer.from(hashPin(pin ?? '', s.pin_salt)), Buffer.from(s.pin_hash));
    if (!ok) throw E(401, 'bad_login', 'Wrong name or PIN.');
    const token = crypto.randomBytes(24).toString('base64url');
    q('INSERT INTO sessions (token_hash, staff_id, expires_at) VALUES (?,?,?)').run(crypto.createHash('sha256').update(token).digest('hex'), s.id, now() + cfg.sessionMs);
    audit(cafe.id, `${s.name} (${s.role})`, 'Signed in');
    return { token, staff: { name: s.name, role: s.role }, cafe: cafe.slug };
  }
  function actorFromToken(token) {
    if (!token) throw E(401, 'auth_required', 'Please sign in.');
    const h = crypto.createHash('sha256').update(token).digest('hex');
    const s = q('SELECT s.id, s.cafe_id, s.name, s.role, ss.expires_at FROM sessions ss JOIN staff s ON s.id = ss.staff_id WHERE ss.token_hash = ?').get(h);
    if (!s || s.expires_at < now()) throw E(401, 'auth_required', 'Session expired. Please sign in again.');
    return { id: s.id, cafe_id: s.cafe_id, name: s.name, role: s.role };
  }
  const logout = (token) => q('DELETE FROM sessions WHERE token_hash = ?').run(crypto.createHash('sha256').update(token).digest('hex'));

  // ---------- staff: orders ----------
  const staffOrder = (actor, id) => {
    const o = orderById(Number(id));
    if (!o || o.cafe_id !== actor.cafe_id) throw E(404, 'order_not_found', 'Order not found.');
    return o;
  };
  const view = (o) => orderView(o, { staff: true });

  function listOrders(actor, { scope = 'active' } = {}) {
    const rows = scope === 'active'
      ? q(`SELECT * FROM orders WHERE cafe_id = ? AND status IN ('awaiting_payment','received','preparing','ready') ORDER BY id`).all(actor.cafe_id)
      : q('SELECT * FROM orders WHERE cafe_id = ? ORDER BY id DESC LIMIT 100').all(actor.cafe_id);
    return rows.map(view);
  }

  function advance(actor, id, action) {
    return tx(db, () => {
      const o = staffOrder(actor, id);
      const by = actorText(actor);
      const rule = { start: ['received', 'preparing', 'preparing_at'], ready: ['preparing', 'ready', 'ready_at'], collect: ['ready', 'collected', 'collected_at'] }[action];
      if (!rule) throw E(400, 'invalid_action', 'Unknown action.');
      if (o.status !== rule[0]) {
        throw E(409, 'invalid_transition', o.status === 'awaiting_payment' ? `${o.number} is not paid yet. Take payment first.` : `${o.number} is ${o.status}; cannot ${action}.`);
      }
      q(`UPDATE orders SET status = ?, ${rule[2]} = ? WHERE id = ?`).run(rule[1], now(), o.id);
      const n = orderById(o.id);
      audit(n.cafe_id, by, `${n.number} -> ${n.status}`);
      if (n.status === 'ready') notifier.send(n, 'ready');
      emitOrder(n);
      return view(n);
    });
  }

  function markPaid(actor, id, method = 'cash') {
    need(actor, COUNTER_ROLES);
    if (!COUNTER_METHODS.includes(method)) throw E(400, 'invalid_method', 'Method must be cash, card or other.');
    return tx(db, () => {
      const o = staffOrder(actor, id);
      if (o.status !== 'awaiting_payment') throw E(409, 'not_payable', `${o.number} is not waiting for payment.`);
      const due = o.total - netPaid(o.id);
      if (due > 0) addPayment(o.id, 'counter_' + method, due, 'succeeded');
      return view(settle(o, actorText(actor)));
    });
  }

  function staffCancel(actor, id, reason) {
    need(actor, COUNTER_ROLES);
    const why = String(reason ?? '').trim().slice(0, 80);
    if (!why) throw E(400, 'reason_required', 'Choose a reason for cancelling.');
    return tx(db, () => {
      const o = staffOrder(actor, id);
      if (!ACTIVE.includes(o.status)) throw E(409, 'invalid_transition', `${o.number} is already ${o.status}.`);
      const { order, refund } = cancelCore(o, { reason: why, by: actorText(actor), role: actor.role });
      return { order: view(order), refund };
    });
  }

  function staffChange(actor, id, lines, collect) {
    need(actor, COUNTER_ROLES);
    return tx(db, () => {
      const o = staffOrder(actor, id);
      if (!['awaiting_payment', 'received', 'preparing'].includes(o.status)) throw E(409, 'invalid_transition', `${o.number} is ${o.status} and can no longer be changed. Use remake instead.`);
      return view(repriceCore(o, lines, { by: actorText(actor), role: actor.role, customer: false, collect }));
    });
  }

  function remake(actor, id, reason) {
    need(actor, COUNTER_ROLES);
    const why = String(reason ?? '').trim().slice(0, 80);
    if (!why) throw E(400, 'reason_required', 'Say why it is being remade.');
    return tx(db, () => {
      const o = staffOrder(actor, id);
      if (!['preparing', 'ready', 'collected'].includes(o.status)) throw E(409, 'invalid_transition', `${o.number} cannot be remade from ${o.status}.`);
      q("UPDATE orders SET status = 'preparing', ready_at = NULL, collected_at = NULL, remakes = remakes + 1 WHERE id = ?").run(o.id);
      audit(o.cafe_id, actorText(actor), `${o.number} sent back to remake (${why})`);
      const n = orderById(o.id);
      emitOrder(n);
      return view(n);
    });
  }

  function remind(actor, id) {
    need(actor, STAFF_ALL);
    return tx(db, () => {
      const o = staffOrder(actor, id);
      if (o.status !== 'ready') throw E(409, 'invalid_transition', `${o.number} is not waiting at the counter.`);
      q('UPDATE orders SET reminded_at = ? WHERE id = ?').run(now(), o.id);
      audit(o.cafe_id, actorText(actor), `Reminder sent for ${o.number}`);
      const n = orderById(o.id);
      notifier.send(n, 'ready_reminder');
      emitOrder(n);
      return view(n);
    });
  }

  function findOrder(actor, number) {
    need(actor, COUNTER_ROLES);
    const m = String(number ?? '').trim().match(/^([A-Za-z]+)\s*-?\s*(\d+)$/);
    if (!m) throw E(400, 'invalid_number', 'Enter an order number like A-24.');
    const o = q('SELECT * FROM orders WHERE cafe_id = ? AND number = ? ORDER BY id DESC LIMIT 1').get(actor.cafe_id, `${m[1].toUpperCase()}-${Number(m[2])}`);
    if (!o) throw E(404, 'order_not_found', 'No order with that number today.');
    return view(o);
  }

  function walkIn(actor, input) {
    need(actor, COUNTER_ROLES);
    const cafe = cafeById(actor.cafe_id);
    const payNow = input.payNow;
    if (payNow && !COUNTER_METHODS.includes(payNow)) throw E(400, 'invalid_method', 'Method must be cash, card or other.');
    return tx(db, () => {
      const v = createOrder(cafe.slug, { ...input, payMethod: 'counter' }, { bypassStatus: true, staffActor: actor });
      if (!payNow) return v;
      return markPaid(actor, v.id, payNow);
    });
  }

  // ---------- staff: refunds ----------
  function listRefunds(actor, status) {
    need(actor, COUNTER_ROLES);
    const rows = status
      ? q('SELECT r.*, o.number FROM refunds r JOIN orders o ON o.id = r.order_id WHERE r.cafe_id = ? AND r.status = ? ORDER BY r.id DESC').all(actor.cafe_id, status)
      : q('SELECT r.*, o.number FROM refunds r JOIN orders o ON o.id = r.order_id WHERE r.cafe_id = ? ORDER BY r.id DESC LIMIT 100').all(actor.cafe_id);
    return rows.map((r) => ({ id: r.id, order: r.number, amount: r.amount, method: r.method, status: r.status, reason: r.reason, requestedBy: r.requested_by, decidedBy: r.decided_by, createdAt: r.created_at }));
  }
  function decideRefund(actor, id, approve) {
    need(actor, ['owner']);
    return tx(db, () => {
      const r = q('SELECT * FROM refunds WHERE id = ? AND cafe_id = ?').get(Number(id), actor.cafe_id);
      if (!r) throw E(404, 'refund_not_found', 'Refund not found.');
      if (r.status !== 'pending_approval') throw E(409, 'already_decided', 'This refund has already been decided.');
      const by = actorText(actor);
      if (!approve) {
        q("UPDATE refunds SET status = 'rejected', decided_by = ?, updated_at = ? WHERE id = ?").run(by, now(), r.id);
        audit(actor.cafe_id, by, `Refund of Rs. ${r.amount} rejected`);
      } else {
        q('UPDATE refunds SET decided_by = ? WHERE id = ?').run(by, r.id);
        finalizeRefund(r.id, by, false); // cash approved by owner is handed over by the cashier -> 'due'
      }
      return q('SELECT * FROM refunds WHERE id = ?').get(r.id);
    });
  }
  function settleRefund(actor, id) {
    need(actor, COUNTER_ROLES);
    return tx(db, () => {
      const r = q('SELECT * FROM refunds WHERE id = ? AND cafe_id = ?').get(Number(id), actor.cafe_id);
      if (!r || r.status !== 'due') throw E(404, 'refund_not_found', 'No cash refund waiting to be handed over.');
      q("UPDATE refunds SET status = 'done', updated_at = ? WHERE id = ?").run(now(), r.id);
      audit(actor.cafe_id, actorText(actor), `Cash refund of Rs. ${r.amount} handed over`);
      return { ok: true };
    });
  }

  // ---------- staff: café status, stock, settings ----------
  function heartbeat(actor) {
    q('UPDATE cafes SET last_heartbeat = ? WHERE id = ?').run(now(), actor.cafe_id);
    return { ok: true, status: effectiveStatus(cafeById(actor.cafe_id)) };
  }
  function setCafeStatus(actor, input) {
    return tx(db, () => {
      const c = cafeById(actor.cafe_id);
      const next = input.status ?? c.status;
      if (!['open', 'busy', 'closed', 'offline'].includes(next)) throw E(400, 'invalid_status', 'Status must be open, busy, closed or offline.');
      const extra = input.busyExtraMin ?? c.busy_extra_min;
      if (!Number.isInteger(extra) || extra < 0 || extra > 120) throw E(400, 'invalid_busy_minutes', 'Extra wait must be between 0 and 120 minutes.');
      const msg = input.pauseMessage === undefined ? c.pause_message : (String(input.pauseMessage).trim().slice(0, 120) || null);
      q('UPDATE cafes SET status = ?, busy_extra_min = ?, pause_message = ? WHERE id = ?').run(next, extra, msg, c.id);
      audit(c.id, actorText(actor), `Online ordering: ${next}${next === 'busy' ? ` (+${extra} min)` : ''}${msg && ['closed', 'offline'].includes(next) ? ` — “${msg}”` : ''}`);
      emitPublic(c.id);
      return cafeView(cafeById(c.id));
    });
  }
  function setAvailable(actor, itemId, available) {
    need(actor, ['barista', 'owner']);
    const item = q('SELECT * FROM menu_items WHERE id = ? AND cafe_id = ?').get(Number(itemId), actor.cafe_id);
    if (!item) throw E(404, 'item_not_found', 'Item not found.');
    q('UPDATE menu_items SET available = ? WHERE id = ?').run(available ? 1 : 0, item.id);
    audit(actor.cafe_id, actorText(actor), `${item.name} marked ${available ? 'available' : 'sold out'}`);
    emitPublic(actor.cafe_id);
    return { id: item.id, available: Boolean(available) };
  }
  function validateOptions(opts) {
    if (!Array.isArray(opts) || opts.length > 8) throw E(400, 'invalid_options', 'Options must be a list of at most 8 groups.');
    for (const g of opts) {
      if (!g || typeof g.key !== 'string' || typeof g.label !== 'string' || !Array.isArray(g.choices) || g.choices.length < 1 || g.choices.length > 12) throw E(400, 'invalid_options', 'Each option group needs key, label and choices.');
      for (const c of g.choices) if (typeof c.key !== 'string' || typeof c.label !== 'string' || (c.delta !== undefined && !Number.isInteger(c.delta))) throw E(400, 'invalid_options', 'Each choice needs key, label and an integer delta.');
    }
    return opts;
  }
  function saveItem(actor, id, input) {
    need(actor, ['owner']);
    const cur = id ? q('SELECT * FROM menu_items WHERE id = ? AND cafe_id = ?').get(Number(id), actor.cafe_id) : null;
    if (id && !cur) throw E(404, 'item_not_found', 'Item not found.');
    const m = { ...(cur ?? { category: '', name: '', name_ur: null, description: null, description_ur: null, base_price: 0, available: 1, options: '[]', sort: 0 }) };
    if (input.category !== undefined) m.category = String(input.category).slice(0, 40);
    if (input.name !== undefined) m.name = String(input.name).slice(0, 80);
    if (input.nameUr !== undefined) m.name_ur = input.nameUr ? String(input.nameUr).slice(0, 80) : null;
    if (input.description !== undefined) m.description = input.description ? String(input.description).slice(0, 200) : null;
    if (input.descriptionUr !== undefined) m.description_ur = input.descriptionUr ? String(input.descriptionUr).slice(0, 200) : null;
    if (input.basePrice !== undefined) {
      if (!Number.isInteger(input.basePrice) || input.basePrice < 0 || input.basePrice > 100000) throw E(400, 'invalid_price', 'Price must be a whole number of rupees.');
      m.base_price = input.basePrice;
    }
    if (input.options !== undefined) m.options = json(validateOptions(input.options));
    if (input.available !== undefined) m.available = input.available ? 1 : 0;
    if (!m.name.trim() || !m.category.trim()) throw E(400, 'invalid_item', 'Name and category are required.');
    if (cur) {
      q('UPDATE menu_items SET category=?, name=?, name_ur=?, description=?, description_ur=?, base_price=?, available=?, options=? WHERE id=?').run(m.category, m.name, m.name_ur, m.description, m.description_ur, m.base_price, m.available, m.options, cur.id);
    } else {
      id = Number(q('INSERT INTO menu_items (cafe_id, category, name, name_ur, description, description_ur, base_price, available, options, sort) VALUES (?,?,?,?,?,?,?,?,?,?)').run(actor.cafe_id, m.category, m.name, m.name_ur, m.description, m.description_ur, m.base_price, m.available, m.options, 999).lastInsertRowid);
    }
    audit(actor.cafe_id, actorText(actor), `Menu: ${cur ? 'updated' : 'added'} ${m.name} (Rs. ${m.base_price})`);
    emitPublic(actor.cafe_id);
    return { id: cur ? cur.id : id };
  }
  function updateCafe(actor, input) {
    need(actor, ['owner']);
    const c = cafeById(actor.cafe_id);
    const next = { ...c };
    if (input.name !== undefined) next.name = String(input.name).trim().slice(0, 60) || c.name;
    if (input.tagline !== undefined) next.tagline = String(input.tagline).trim().slice(0, 80) || null;
    if (input.wifiSsid !== undefined) next.wifi_ssid = String(input.wifiSsid).trim().slice(0, 40) || null;
    if (input.wifiPassword !== undefined) next.wifi_password = String(input.wifiPassword).slice(0, 63) || null;
    if (input.taxRate !== undefined) {
      if (typeof input.taxRate !== 'number' || input.taxRate < 0 || input.taxRate > 0.3) throw E(400, 'invalid_tax', 'Tax rate must be between 0 and 0.30.');
      next.tax_rate = input.taxRate;
    }
    if (input.serviceMode !== undefined) {
      if (!['counter', 'table'].includes(input.serviceMode)) throw E(400, 'invalid_mode', 'Service mode must be counter or table.');
      next.service_mode = input.serviceMode;
    }
    if (input.paymentMethods !== undefined) {
      if (!Array.isArray(input.paymentMethods) || !input.paymentMethods.every((m) => PROVIDER_META[m])) throw E(400, 'invalid_methods', 'Unknown payment method.');
      next.payment_methods = json([...new Set(input.paymentMethods)]);
    }
    if (input.heartbeatRequired !== undefined) next.heartbeat_required = input.heartbeatRequired ? 1 : 0;
    q('UPDATE cafes SET name=?, tagline=?, wifi_ssid=?, wifi_password=?, tax_rate=?, service_mode=?, payment_methods=?, heartbeat_required=? WHERE id=?').run(next.name, next.tagline, next.wifi_ssid, next.wifi_password, next.tax_rate, next.service_mode, next.payment_methods, next.heartbeat_required, c.id);
    audit(c.id, actorText(actor), 'Café settings updated');
    emitPublic(c.id);
    return cafeView(cafeById(c.id));
  }

  function auditLog(actor, limit = 100) {
    need(actor, ['owner']);
    return q('SELECT at, actor, text FROM audit WHERE cafe_id = ? ORDER BY id DESC LIMIT ?').all(actor.cafe_id, Math.min(Number(limit) || 100, 500));
  }
  function summary(actor) {
    need(actor, ['owner']);
    const since = new Date(now() + 5 * 3600e3).toISOString().slice(0, 10);
    const startMs = Date.parse(since + 'T00:00:00Z') - 5 * 3600e3;
    const orders = q("SELECT COUNT(*) n FROM orders WHERE cafe_id = ? AND created_at >= ? AND status != 'cancelled' AND paid_at IS NOT NULL").get(actor.cafe_id, startMs).n;
    const byProvider = q("SELECT p.provider, COALESCE(SUM(p.amount - p.refunded_amount),0) v FROM payments p JOIN orders o ON o.id = p.order_id WHERE o.cafe_id = ? AND o.created_at >= ? AND p.status = 'succeeded' GROUP BY p.provider").all(actor.cafe_id, startMs);
    const cancelled = q("SELECT COUNT(*) n FROM orders WHERE cafe_id = ? AND created_at >= ? AND status = 'cancelled'").get(actor.cafe_id, startMs).n;
    return { orders, cancelled, revenue: byProvider.filter((r) => r.provider !== 'credit').reduce((s, r) => s + r.v, 0), byProvider: Object.fromEntries(byProvider.map((r) => [r.provider, r.v])) };
  }
  function addStaff(actor, input) {
    need(actor, ['owner']);
    createStaff(actor.cafe_id, input.name, input.role, input.pin);
    audit(actor.cafe_id, actorText(actor), `Staff added: ${input.name} (${input.role})`);
    return { ok: true };
  }

  // ---------- demo mode helpers (only reachable when DEMO_MODE is on) ----------
  function resetDemo(actor) {
    need(actor, ['owner']);
    return tx(db, () => {
      const id = actor.cafe_id;
      const mine = 'SELECT id FROM orders WHERE cafe_id = ?';
      q('DELETE FROM notifications WHERE cafe_id = ?').run(id);
      q('DELETE FROM refunds WHERE cafe_id = ?').run(id);
      q('DELETE FROM credit_entries WHERE cafe_id = ?').run(id);
      q(`DELETE FROM payments WHERE order_id IN (${mine})`).run(id);
      q(`DELETE FROM order_lines WHERE order_id IN (${mine})`).run(id);
      q('DELETE FROM orders WHERE cafe_id = ?').run(id);
      q('DELETE FROM audit WHERE cafe_id = ?').run(id);
      q("UPDATE cafes SET status = 'open', pause_message = NULL, order_day = NULL, order_seq = 0 WHERE id = ?").run(id);
      q('UPDATE menu_items SET available = 1 WHERE cafe_id = ?').run(id);
      audit(id, actorText(actor), 'Demo reset');
      emitPublic(id);
      return { ok: true };
    });
  }
  const demoMessages = () => q('SELECT channel, to_phone, body, status, at FROM notifications ORDER BY id DESC LIMIT 20').all();

  return {
    resetDemo, demoMessages,
    cfg, db, payments,
    cafeBySlug, cafeView: (slug) => cafeView(cafeBySlug(slug)), effectiveStatus, createOrder, startPayment, handleWebhook, sandboxComplete,
    orderView: (token) => orderView(orderByToken(token)),
    ordersByTokens: (tokens) => tokens.slice(0, 10).map((t) => q('SELECT * FROM orders WHERE token = ?').get(String(t))).filter(Boolean).map((o) => orderView(o)),
    customerCancel, customerEdit, sweep, createStaff, login, logout, actorFromToken,
    listOrders, advance, markPaid, staffCancel, staffChange, remake, remind, findOrder, walkIn,
    listRefunds, decideRefund, settleRefund, heartbeat, setCafeStatus, setAvailable, saveItem, updateCafe, auditLog, summary, addStaff,
    creditBalance: (slug, phone) => creditBalance(cafeBySlug(slug).id, normalizePhone(phone)),
    staffCafeView: (actor) => cafeView(cafeById(actor.cafe_id)),
  };
}
