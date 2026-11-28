import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot } from './app.js';
import { ApiError, E } from './errors.js';
import { seedDemo } from './seed.js';

const MAX_BODY = 100 * 1024;
const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(here, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

// simple in-memory limiter: max `limit` hits per `windowMs` per key
function limiter(limit, windowMs, now) {
  const hits = new Map();
  return (key) => {
    const t = now();
    const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
    if (arr.length >= limit) { hits.set(key, arr); return false; }
    arr.push(t);
    hits.set(key, arr);
    return true;
  };
}

export function createServer(app, { env = process.env } = {}) {
  const { service, bus, now } = app;
  const prod = env.NODE_ENV === 'production';
  const demo = Boolean(env.DEMO_MODE);          // public demo: sandbox payments, reset button, message inbox
  const sandboxOk = !prod || demo;
  const origins = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const orderLimit = limiter(20, 60e3, now);
  const payLimit = limiter(30, 60e3, now);
  const loginFails = new Map(); // ip|cafe -> {n, until}
  const routes = [];
  const route = (method, pattern, handler, opts = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    routes.push({ method, re, keys, handler, ...opts });
  };

  const ipOf = (req) => (env.TRUST_PROXY ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '') || req.socket.remoteAddress || 'unknown';
  const bearer = (req, url) => {
    const h = req.headers.authorization || '';
    return h.startsWith('Bearer ') ? h.slice(7) : null;
  };
  const staff = (req, url) => service.actorFromToken(bearer(req, url) || url.searchParams.get('access_token'));

  // ----- public -----
  route('GET', '/health', () => ({ ok: true }));
  route('GET', '/api/cafes/:slug', ({ params }) => service.cafeView(params.slug));
  route('POST', '/api/cafes/:slug/orders', ({ params, body, ip }) => {
    if (!orderLimit(ip)) throw E(429, 'rate_limited', 'Too many requests. Please wait a moment.');
    return [201, service.createOrder(params.slug, body)];
  });
  route('GET', '/api/cafes/:slug/credit', ({ params, url }) => ({ credit: service.creditBalance(params.slug, url.searchParams.get('phone')) }));
  route('GET', '/api/orders', ({ url }) => ({ orders: service.ordersByTokens((url.searchParams.get('tokens') || '').split(',').filter(Boolean)) }));
  route('GET', '/api/orders/:token', ({ params }) => service.orderView(params.token));
  route('POST', '/api/orders/:token/pay', ({ params, body, ip }) => {
    if (!payLimit(ip)) throw E(429, 'rate_limited', 'Too many requests. Please wait a moment.');
    return service.startPayment(params.token, body.provider, body);
  });
  route('POST', '/api/orders/:token/cancel', ({ params }) => service.customerCancel(params.token));
  route('PUT', '/api/orders/:token/lines', ({ params, body }) => service.customerEdit(params.token, body.lines));
  route('POST', '/api/webhooks/:provider', ({ params, raw, req }) => service.handleWebhook(params.provider, raw, String(req.headers['x-signature'] || '')));
  route('GET', '/api/config', () => ({ demo }));
  if (demo) {
    route('GET', '/api/demo/messages', () => ({ messages: service.demoMessages() }));
    route('POST', '/api/demo/reset', ({ actor }) => service.resetDemo(actor), { staff: true });
  }
  if (sandboxOk) {
    route('POST', '/api/sandbox/payments/:id/complete', ({ params, body }) => service.sandboxComplete(Number(params.id), body.outcome));
  }

  // ----- staff -----
  route('POST', '/api/staff/login', ({ body, ip }) => {
    const key = ip + '|' + body.cafe;
    const f = loginFails.get(key);
    if (f && f.until > now()) throw E(429, 'locked', 'Too many wrong attempts. Try again in a few minutes.');
    try {
      const r = service.login(body.cafe, body.name, body.pin);
      loginFails.delete(key);
      return r;
    } catch (e) {
      if (e.code === 'bad_login') {
        const n = (f && f.until > 0 && f.until <= now() ? 0 : f?.n || 0) + 1;
        loginFails.set(key, { n, until: n >= 5 ? now() + 5 * 60e3 : 0 });
      }
      throw e;
    }
  });
  route('POST', '/api/staff/logout', ({ req }) => { service.logout(bearer(req) || ''); return { ok: true }; });
  route('GET', '/api/staff/me', ({ actor }) => ({ name: actor.name, role: actor.role, cafe: service.staffCafeView(actor) }), { staff: true });
  route('POST', '/api/staff/heartbeat', ({ actor }) => service.heartbeat(actor), { staff: true });
  route('GET', '/api/staff/orders', ({ actor, url }) => ({ orders: service.listOrders(actor, { scope: url.searchParams.get('scope') || 'active' }) }), { staff: true });
  route('GET', '/api/staff/orders/find', ({ actor, url }) => service.findOrder(actor, url.searchParams.get('number')), { staff: true });
  route('POST', '/api/staff/orders', ({ actor, body }) => [201, service.walkIn(actor, body)], { staff: true });
  route('POST', '/api/staff/orders/:id/advance', ({ actor, params, body }) => service.advance(actor, params.id, body.action), { staff: true });
  route('POST', '/api/staff/orders/:id/mark-paid', ({ actor, params, body }) => service.markPaid(actor, params.id, body.method), { staff: true });
  route('POST', '/api/staff/orders/:id/cancel', ({ actor, params, body }) => service.staffCancel(actor, params.id, body.reason), { staff: true });
  route('PUT', '/api/staff/orders/:id/lines', ({ actor, params, body }) => service.staffChange(actor, params.id, body.lines, body.collect), { staff: true });
  route('POST', '/api/staff/orders/:id/remake', ({ actor, params, body }) => service.remake(actor, params.id, body.reason), { staff: true });
  route('POST', '/api/staff/orders/:id/remind', ({ actor, params }) => service.remind(actor, params.id), { staff: true });
  route('GET', '/api/staff/refunds', ({ actor, url }) => ({ refunds: service.listRefunds(actor, url.searchParams.get('status')) }), { staff: true });
  route('POST', '/api/staff/refunds/:id/approve', ({ actor, params }) => service.decideRefund(actor, params.id, true), { staff: true });
  route('POST', '/api/staff/refunds/:id/reject', ({ actor, params }) => service.decideRefund(actor, params.id, false), { staff: true });
  route('POST', '/api/staff/refunds/:id/settle', ({ actor, params }) => service.settleRefund(actor, params.id), { staff: true });
  route('PUT', '/api/staff/cafe/status', ({ actor, body }) => service.setCafeStatus(actor, body), { staff: true });
  route('PUT', '/api/staff/cafe', ({ actor, body }) => service.updateCafe(actor, body), { staff: true });
  route('PUT', '/api/staff/menu/:id/available', ({ actor, params, body }) => service.setAvailable(actor, params.id, Boolean(body.available)), { staff: true });
  route('POST', '/api/staff/menu', ({ actor, body }) => [201, service.saveItem(actor, null, body)], { staff: true });
  route('PUT', '/api/staff/menu/:id', ({ actor, params, body }) => service.saveItem(actor, params.id, body), { staff: true });
  route('GET', '/api/staff/audit', ({ actor }) => ({ entries: service.auditLog(actor) }), { staff: true });
  route('GET', '/api/staff/summary', ({ actor }) => service.summary(actor), { staff: true });
  route('POST', '/api/staff/users', ({ actor, body }) => [201, service.addStaff(actor, body)], { staff: true });

  // ----- live updates (Server-Sent Events) -----
  function sse(req, res, topic) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', ...cors(req) });
    res.write('retry: 3000\n\n');
    const send = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    bus.on(topic, send);
    const ping = setInterval(() => res.write(': ping\n\n'), 25e3);
    req.on('close', () => { clearInterval(ping); bus.off(topic, send); });
  }
  const sseRoutes = [
    [/^\/api\/cafes\/([^/]+)\/events$/, (m) => `pub:${service.cafeBySlug(m[1]).id}`, false],
    [/^\/api\/orders\/([^/]+)\/events$/, (m) => { service.orderView(m[1]); return `order:${m[1]}`; }, false],
    [/^\/api\/staff\/events$/, (m, actor) => `cafe:${actor.cafe_id}`, true],
  ];

  function cors(req) {
    const o = req.headers.origin;
    const h = { Vary: 'Origin' };
    if (o && (origins.includes(o) || (!prod && !origins.length))) {
      h['Access-Control-Allow-Origin'] = o;
      h['Access-Control-Allow-Headers'] = 'content-type, authorization';
      h['Access-Control-Allow-Methods'] = 'GET, POST, PUT, OPTIONS';
    }
    return h;
  }
  const send = (req, res, status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...cors(req) });
    res.end(JSON.stringify(payload));
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(E(413, 'too_large', 'Request too large.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

  function serveStatic(req, res, pathname) {
    let rel = pathname;
    if (rel === '/') rel = '/index.html';
    else if (/^\/(c|o)\/[^/]+$/.test(rel)) rel = '/index.html';          // customer app: /c/<café>, /o/<order token>
    else if (rel === '/staff' || rel === '/dash') rel = '/dash.html';
    else if (demo && rel === '/inbox') rel = '/inbox.html';
    else if (sandboxOk && /^\/sandbox\/pay\/\d+$/.test(rel)) rel = '/sandbox-pay.html'; // fake card page
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
    const headers = { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' };
    if (demo && file.endsWith('.html') && !file.endsWith('inbox.html')) {
      const ribbon = '<style>body{padding-top:22px}header{top:22px!important}.demo-ribbon{position:fixed;top:0;left:0;right:0;height:22px;z-index:99;background:#7A4A00;color:#fff;font:600 12px/22px system-ui,sans-serif;text-align:center;letter-spacing:.3px}</style><div class="demo-ribbon">DEMO · sandbox payments, no real money or messages</div>';
      res.writeHead(200, headers);
      res.end(fs.readFileSync(file, 'utf8').replace(/<body[^>]*>/, (m) => m + ribbon));
      return true;
    }
    res.writeHead(200, headers);
    fs.createReadStream(file).pipe(res);
    return true;
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, cors(req)); return res.end(); }
      for (const [re, topicOf, needsStaff] of sseRoutes) {
        const m = url.pathname.match(re);
        if (m && req.method === 'GET') return sse(req, res, topicOf(m, needsStaff ? staff(req, url) : null));
      }
      let raw = '';
      if (req.method === 'POST' || req.method === 'PUT') raw = await readBody(req);
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = url.pathname.match(r.re);
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        let body = {};
        if (raw && !url.pathname.startsWith('/api/webhooks/')) {
          try { body = JSON.parse(raw); } catch { throw E(400, 'invalid_json', 'Request body must be JSON.'); }
          if (body === null || typeof body !== 'object' || Array.isArray(body)) throw E(400, 'invalid_json', 'Request body must be a JSON object.');
        }
        const actor = r.staff ? staff(req, url) : null;
        const out = await r.handler({ req, url, params, body, raw, actor, ip: ipOf(req) });
        const [status, payload] = Array.isArray(out) ? out : [200, out];
        return send(req, res, status, payload);
      }
      if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
        const page = url.pathname.startsWith('/c/') ? '/index.html' : url.pathname === '/dash' ? '/dash.html' : url.pathname;
        if (serveStatic(req, res, page)) return;
      }
      throw E(404, 'not_found', 'Not found.');
    } catch (e) {
      if (e instanceof ApiError) return send(req, res, e.status, { error: { code: e.code, message: e.message, ...(e.extra ? { details: e.extra } : {}) } });
      console.error(e);
      send(req, res, 500, { error: { code: 'server_error', message: 'Something went wrong on our side.' } });
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const app = boot();
  if (process.env.NODE_ENV !== 'production' || process.env.DEMO_MODE) {
    const pin = (k, d) => (/^\d{6}$/.test(process.env[k] || '') ? process.env[k] : d);
    const o = pin('DEMO_OWNER_PIN', '111111'), c = pin('DEMO_CASHIER_PIN', '222222'), b = pin('DEMO_BARISTA_PIN', '333333');
    seedDemo(app.service, app.db, { demo: Boolean(process.env.DEMO_MODE), owner: ['Owner', o], cashier: ['Cashier', c], barista: ['Barista', b] });
    console.log(process.env.DEMO_MODE ? 'Demo mode: café "demo" ready (staff PINs from DEMO_*_PIN, or defaults).' : 'Dev mode: demo café "demo" ready. Staff sign-in: Owner 111111 / Cashier 222222 / Barista 333333');
  }
  setInterval(() => app.service.sweep(), 15e3).unref();
  const port = Number(process.env.PORT || 3000);
  createServer(app).listen(port, () => console.log(`Café QR backend listening on http://localhost:${port}`));
}
