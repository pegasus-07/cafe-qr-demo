import { EventEmitter } from 'node:events';
import { openDb } from './db.js';
import { createPayments } from './payments/index.js';
import { createNotifier, mockChannel } from './notify.js';
import { createService } from './service.js';

// Wires everything together. Tests pass their own `deps` (fake clock, mock channels).
export function boot({ env = process.env, deps = {} } = {}) {
  const db = deps.db ?? openDb(env.DB_PATH || ':memory:');
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  const now = deps.now ?? Date.now;
  const whatsapp = deps.whatsapp ?? mockChannel('whatsapp'); // TODO(live): WhatsApp Business Cloud API adapter
  const sms = deps.sms ?? mockChannel('sms');                // TODO(live): SMS gateway adapter
  const payments = deps.payments ?? createPayments({ env });
  const notifier = createNotifier({ db, whatsapp, sms, now, publicUrl: env.PUBLIC_URL || 'http://localhost:3000' });
  const service = createService({ db, payments, notifier, bus, now, config: deps.config });
  return { db, bus, service, notifier, whatsapp, sms, payments, now };
}
