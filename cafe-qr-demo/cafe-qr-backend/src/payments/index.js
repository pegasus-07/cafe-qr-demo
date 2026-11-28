import crypto from 'node:crypto';
import { E, normalizePhone } from '../errors.js';

/*
 * Payment provider layer.
 *
 * Every provider implements the same interface:
 *   init({ payment, order, input })  -> { providerRef, instructions }   starts a payment
 *   verifyWebhook(rawBody, signature) -> { providerRef, status, amount } | null   (null = bad signature)
 *   refund({ payment, amount })       -> { ref }                         refund to the original method
 *
 * Today every provider runs in SANDBOX mode: a mock that behaves like the real thing
 * (same shapes, signed webhooks) so the rest of the system is built against the final contract.
 * When a bank / gateway agreement exists, replace the sandbox adapter with a live adapter in
 * ./live.js and set PAYMENTS_<PROVIDER>=live. Nothing else in the system changes.
 *
 * Modes (env PAYMENTS_RAAST, PAYMENTS_JAZZCASH, PAYMENTS_EASYPAISA, PAYMENTS_CARD):
 *   sandbox (default) | live | off
 */

export const PROVIDER_META = {
  raast: { label: 'Raast (bank transfer)', label_ur: 'راست (بینک ٹرانسفر)', kind: 'qr' },
  jazzcash: { label: 'JazzCash', label_ur: 'جاز کیش', kind: 'wallet' },
  easypaisa: { label: 'Easypaisa', label_ur: 'ایزی پیسہ', kind: 'wallet' },
  card: { label: 'Debit / credit card', label_ur: 'ڈیبٹ / کریڈٹ کارڈ', kind: 'redirect' },
};

const rand = (n = 8) => crypto.randomBytes(n).toString('hex');
const sign = (secret, body) => crypto.createHmac('sha256', secret).update(body).digest('hex');

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function sandboxProvider(id, secret) {
  const kind = PROVIDER_META[id].kind;
  return {
    id,
    mode: 'sandbox',
    sign: (body) => sign(secret, body),
    init({ payment, order, input }) {
      const providerRef = `${id}_sbx_${rand(6)}`;
      if (kind === 'wallet') {
        const wallet = normalizePhone(input?.walletNumber);
        if (!wallet) throw E(400, 'invalid_wallet_number', 'Enter the mobile number of your wallet account (03XX XXXXXXX).');
        return {
          providerRef,
          instructions: {
            type: 'wallet_push',
            walletNumber: wallet,
            message: `Approve the Rs. ${payment.amount} request in your ${PROVIDER_META[id].label} app (or on the USSD prompt) to finish paying.`,
          },
        };
      }
      if (kind === 'qr') {
        return {
          providerRef,
          instructions: {
            type: 'qr',
            payload: `SANDBOX-RAAST|${providerRef}|PKR${payment.amount}|${order.number}`,
            reference: providerRef,
            message: 'Scan this Raast QR in any banking app and pay the exact amount.',
          },
        };
      }
      return {
        providerRef,
        instructions: {
          type: 'redirect',
          url: `/sandbox/pay/${payment.id}?t=${order.token}`,
          message: 'You will be taken to a secure card page to finish paying.',
        },
      };
    },
    verifyWebhook(rawBody, signature) {
      if (!safeEqual(signature, sign(secret, rawBody))) return null;
      let p;
      try { p = JSON.parse(rawBody); } catch { return null; }
      if (typeof p.providerRef !== 'string' || !['succeeded', 'failed'].includes(p.status) || !Number.isInteger(p.amount)) return null;
      return { providerRef: p.providerRef, status: p.status, amount: p.amount };
    },
    refund({ payment, amount }) {
      if (amount > payment.amount - payment.refunded_amount) throw E(400, 'refund_too_large', 'Refund is larger than the amount paid.');
      return { ref: `${id}_sbx_refund_${rand(5)}` };
    },
  };
}

function liveProvider(id) {
  const todo = () => {
    throw E(501, 'provider_not_configured', `${PROVIDER_META[id].label} is set to live mode but no real integration is installed yet.`);
  };
  // TODO(live): implement against the provider's merchant API once the agreement and credentials exist.
  return { id, mode: 'live', init: todo, verifyWebhook: todo, refund: todo };
}

export function createPayments({ env = process.env, secret = env.PAYMENT_WEBHOOK_SECRET || 'dev-only-secret' } = {}) {
  const providers = {};
  for (const id of Object.keys(PROVIDER_META)) {
    const mode = (env[`PAYMENTS_${id.toUpperCase()}`] || 'sandbox').toLowerCase();
    if (mode === 'off') continue;
    providers[id] = mode === 'live' ? liveProvider(id) : sandboxProvider(id, secret);
  }
  return {
    get(id) {
      const p = providers[id];
      if (!p) throw E(400, 'unknown_provider', 'That payment method is not available.');
      return p;
    },
    has: (id) => Boolean(providers[id]),
    // Methods this café has switched on AND the platform supports
    enabledFor(cafe) {
      let allowed = [];
      try { allowed = JSON.parse(cafe.payment_methods); } catch {}
      return allowed.filter((id) => providers[id]).map((id) => ({ id, ...PROVIDER_META[id], mode: providers[id].mode }));
    },
  };
}
