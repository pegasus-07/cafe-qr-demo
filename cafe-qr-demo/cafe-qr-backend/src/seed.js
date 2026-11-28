import { tx } from './db.js';

const sizes = (a, b, c) => ({ key: 'size', label: 'Size', label_ur: 'سائز', required: true, choices: [
  { key: 's', label: 'Small', label_ur: 'چھوٹا', delta: a }, { key: 'm', label: 'Medium', label_ur: 'درمیانہ', delta: b, default: true }, { key: 'l', label: 'Large', label_ur: 'بڑا', delta: c }] });
const milk = { key: 'milk', label: 'Milk', label_ur: 'دودھ', choices: [
  { key: 'whole', label: 'Whole milk', label_ur: 'عام دودھ', delta: 0, default: true }, { key: 'oat', label: 'Oat milk', label_ur: 'اوٹ دودھ', delta: 80 }, { key: 'almond', label: 'Almond milk', label_ur: 'بادام کا دودھ', delta: 100 }] };
const sugar = { key: 'sugar', label: 'Sugar', label_ur: 'چینی', choices: [
  { key: 'none', label: 'No sugar', label_ur: 'بغیر چینی', delta: 0 }, { key: 'normal', label: 'Normal', label_ur: 'معمول', delta: 0, default: true }, { key: 'extra', label: 'Extra sweet', label_ur: 'زیادہ میٹھا', delta: 0 }] };
const shot = { key: 'shot', label: 'Extra shot', label_ur: 'اضافی شاٹ', choices: [
  { key: 'none', label: 'No extra shot', label_ur: 'نہیں', delta: 0, default: true }, { key: 'extra', label: 'Extra shot', label_ur: 'ایک اضافی شاٹ', delta: 120 }] };

// Demo menu with placeholder prices. Replace with each café's real menu.
const MENU = [
  ['Coffee', 'Americano', 'امریکانو', 'Espresso with hot water', 'ایسپریسو گرم پانی کے ساتھ', 380, [sizes(-40, 0, 60), shot, sugar]],
  ['Coffee', 'Cappuccino', 'کیپوچینو', 'Espresso, steamed milk, foam', 'ایسپریسو، بھاپ والا دودھ اور جھاگ', 480, [sizes(-40, 0, 60), milk, shot, sugar]],
  ['Coffee', 'Latte', 'لاٹے', 'Smooth espresso with steamed milk', 'نرم ایسپریسو بھاپ والے دودھ کے ساتھ', 520, [sizes(-40, 0, 60), milk, shot, sugar]],
  ['Coffee', 'Flat White', 'فلیٹ وائٹ', 'Double shot, velvety milk', 'ڈبل شاٹ، مخملی دودھ', 540, [milk, sugar]],
  ['Coffee', 'Mocha', 'موکا', 'Espresso, chocolate, steamed milk', 'ایسپریسو، چاکلیٹ اور دودھ', 580, [sizes(-40, 0, 60), milk, shot]],
  ['Cold', 'Iced Latte', 'آئسڈ لاٹے', 'Espresso over ice and cold milk', 'برف اور ٹھنڈے دودھ پر ایسپریسو', 560, [sizes(-40, 0, 60), milk, shot, sugar]],
  ['Cold', 'Cold Brew', 'کولڈ برو', 'Slow-steeped for 18 hours', '18 گھنٹے آہستہ تیار کیا گیا', 520, [sizes(-40, 0, 60), sugar]],
  ['Cold', 'Frappe', 'فریپے', 'Blended coffee with ice cream', 'آئس کریم کے ساتھ بلینڈڈ کافی', 620, [sizes(-40, 0, 60)]],
  ['Tea', 'Karak Chai', 'کڑک چائے', 'Strong, milky and spiced', 'کڑک، دودھ والی مسالہ چائے', 260, [sizes(-30, 0, 50), sugar]],
  ['Tea', 'Green Tea', 'گرین ٹی', 'Light and fresh', 'ہلکی اور تازہ', 240, [sugar]],
  ['Bites', 'Chocolate Brownie', 'چاکلیٹ براؤنی', 'Warm, fudgy', 'گرم اور نرم', 340, []],
  ['Bites', 'Chicken Sandwich', 'چکن سینڈوچ', 'Grilled chicken, mayo, lettuce', 'گرلڈ چکن، مایونیز، لیٹس', 650, []],
  ['Bites', 'Blueberry Muffin', 'بلیو بیری مفن', 'Baked fresh each morning', 'ہر صبح تازہ بیک کیا گیا', 300, []],
];

export function seedDemo(service, db, { demo = false, slug = 'demo', name = 'Bean & Brew (demo)', owner = ['Owner', '111111'], cashier = ['Cashier', '222222'], barista = ['Barista', '333333'] } = {}) {
  return tx(db, () => {
    if (db.prepare('SELECT 1 FROM cafes WHERE slug = ?').get(slug)) return null;
    const id = Number(db.prepare('INSERT INTO cafes (slug, name, tagline, wifi_ssid, wifi_password) VALUES (?, ?, ?, ?, ?)').run(slug, name, 'Specialty coffee & bites', 'BeanBrew-Guest', 'coffee2026').lastInsertRowid);
    MENU.forEach(([category, n, nUr, d, dUr, price, options], i) => {
      db.prepare('INSERT INTO menu_items (cafe_id, category, name, name_ur, description, description_ur, base_price, options, sort) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, category, n, nUr, d, dUr, price, JSON.stringify(options), i);
    });
    if (demo) db.prepare('UPDATE cafes SET heartbeat_required = 0 WHERE id = ?').run(id); // demo: no tablet needs to be signed in
    service.createStaff(id, owner[0], 'owner', owner[1]);
    service.createStaff(id, cashier[0], 'cashier', cashier[1]);
    service.createStaff(id, barista[0], 'barista', barista[1]);
    return id;
  });
}

// `node src/seed.js` seeds the database given by DB_PATH (dev PINs are printed, never use them in production)
if (import.meta.url === `file://${process.argv[1]}`) {
  const { boot } = await import('./app.js');
  const app = boot();
  const id = seedDemo(app.service, app.db);
  console.log(id ? 'Seeded café "demo". Staff sign-in (dev only): Owner 111111, Cashier 222222, Barista 333333' : 'Café "demo" already exists.');
}
