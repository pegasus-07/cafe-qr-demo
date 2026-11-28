/*
 * Alerts: WhatsApp first, SMS as fallback (many phones in Pakistan are non-PTA: no cellular, WhatsApp only over Wi-Fi).
 * Channels are adapters: { name, send(to, body) -> { ok, error? } }.
 * Mock adapters keep messages in memory. Replace with real ones (WhatsApp Business Cloud API, an SMS gateway) later.
 */
export function mockChannel(name, { failFor = new Set() } = {}) {
  return {
    name,
    sent: [],
    failFor,
    send(to, body) {
      if (this.failFor.has(to)) return { ok: false, error: `${name} unreachable` };
      this.sent.push({ to, body });
      return { ok: true };
    },
  };
}

const T = {
  received: {
    en: (v) => `Order ${v.number} received at ${v.cafe}. Ready in about ${v.mins} min. Track it: ${v.url}`,
    ur: (v) => `${v.cafe}: آپ کا آرڈر ${v.number} موصول ہو گیا۔ تقریباً ${v.mins} منٹ میں تیار ہو جائے گا۔ ٹریک کریں: ${v.url}`,
  },
  ready: {
    en: (v) => v.table ? `Order ${v.number} is ready and on its way to Table ${v.table}.` : `Order ${v.number} is ready. Please collect it from the pickup counter.`,
    ur: (v) => v.table ? `آرڈر ${v.number} تیار ہے اور ٹیبل ${v.table} پر آ رہا ہے۔` : `آرڈر ${v.number} تیار ہے۔ براہ کرم پک اپ کاؤنٹر سے وصول کریں۔`,
  },
  ready_reminder: {
    en: (v) => `Reminder: order ${v.number} is waiting at the pickup counter.`,
    ur: (v) => `یاد دہانی: آرڈر ${v.number} پک اپ کاؤنٹر پر آپ کا منتظر ہے۔`,
  },
  cancelled: {
    en: (v) => `Order ${v.number} was cancelled.${v.credit ? ` Rs. ${v.credit} has been added as credit for your next order.` : ''}`,
    ur: (v) => `آرڈر ${v.number} منسوخ کر دیا گیا۔${v.credit ? ` آپ کے اگلے آرڈر کے لیے Rs. ${v.credit} کریڈٹ شامل کر دیا گیا ہے۔` : ''}`,
  },
  expired: {
    en: (v) => `Order ${v.number} was cancelled because it was not paid in time. No charge was made.`,
    ur: (v) => `آرڈر ${v.number} وقت پر ادائیگی نہ ہونے کی وجہ سے منسوخ ہو گیا۔ کوئی رقم نہیں کاٹی گئی۔`,
  },
  refund_credit: {
    en: (v) => `Rs. ${v.credit} has been added as credit for your next order at ${v.cafe}.`,
    ur: (v) => `${v.cafe} پر آپ کے اگلے آرڈر کے لیے Rs. ${v.credit} کریڈٹ شامل کر دیا گیا ہے۔`,
  },
};

export function createNotifier({ db, whatsapp, sms, now = Date.now, publicUrl = 'http://localhost:3000' }) {
  const pending = new Set();
  const log = db.prepare('INSERT INTO notifications (cafe_id, order_id, channel, to_phone, template, body, status, error, at) VALUES (?,?,?,?,?,?,?,?,?)');

  async function deliver(order, template, vars) {
    const body = (T[template][order.lang] || T[template].en)({ ...vars, number: order.number, table: order.table_no, url: `${publicUrl}/o/${order.token}` });
    for (const ch of [whatsapp, sms]) {
      let res;
      try { res = await ch.send(order.phone, body); } catch (e) { res = { ok: false, error: String(e.message || e) }; }
      log.run(order.cafe_id, order.id, ch.name, order.phone, template, body, res.ok ? 'sent' : 'failed', res.error ?? null, now());
      if (res.ok) return;
    }
  }

  return {
    send(order, template, vars = {}) {
      if (!order.phone) return;
      const p = deliver(order, template, vars).catch(() => {}).finally(() => pending.delete(p));
      pending.add(p);
    },
    idle: () => Promise.all([...pending]),
  };
}
