// Usage: DB_PATH=./data.db node src/create-cafe.js <slug> "<Café name>" <ownerName> <6-digit PIN>
import { tx } from './db.js';
import { boot } from './app.js';

const [slug, name, ownerName, pin] = process.argv.slice(2);
if (!slug || !name || !ownerName || !pin) {
  console.error('Usage: node src/create-cafe.js <slug> "<Café name>" <ownerName> <6-digit PIN>');
  process.exit(1);
}
if (!/^[a-z0-9-]{2,40}$/.test(slug)) { console.error('Slug: lowercase letters, numbers and dashes only.'); process.exit(1); }
const app = boot();
tx(app.db, () => {
  const id = Number(app.db.prepare('INSERT INTO cafes (slug, name) VALUES (?, ?)').run(slug, name).lastInsertRowid);
  app.service.createStaff(id, ownerName, 'owner', pin);
});
console.log(`Created café "${name}" (${slug}). The owner can now sign in and add the menu, cashiers and baristas.`);
