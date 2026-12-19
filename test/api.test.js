'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.ADMIN_EMAILS = 'teacher@example.com';
process.env.CLOUDPAYMENTS_PUBLIC_ID = 'pk_test';
process.env.CLOUDPAYMENTS_API_SECRET = 'secret_test';
delete process.env.ANTHROPIC_API_KEY;

const fs = require('node:fs');
const path = require('node:path');
const { open } = require('../server/db');
const { createApp } = require('../server/app');
const { MODULES } = require('../server/course');

// Тесты идут на отдельной пустой базе Postgres: TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres
const ADMIN_URL = process.env.TEST_DATABASE_URL;
const TEST_DB = 'shezhire_test';
let server, base, db;
test.before(async () => {
  if (!ADMIN_URL) throw new Error('Задайте TEST_DATABASE_URL — строку подключения к локальному Postgres для тестов');
  const admin = open(ADMIN_URL);
  await admin.run(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await admin.run(`CREATE DATABASE ${TEST_DB}`);
  await admin.pool.end();
  const url = new URL(ADMIN_URL);
  url.pathname = '/' + TEST_DB;
  db = open(url.toString());
  const dir = path.join(__dirname, '..', 'supabase', 'migrations');
  for (const f of fs.readdirSync(dir).sort()) await db.run(fs.readFileSync(path.join(dir, f), 'utf8'));
  server = createApp(db).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  server?.close();
  await db?.pool.end();
});

// Мини-клиент с cookie.
function client() {
  let cookie = '';
  return async (path, { method, body, raw, headers = {} } = {}) => {
    const res = await fetch(base + path, {
      method: method || (body || raw ? 'POST' : 'GET'),
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
}

const student = client();
const teacher = client();
let orderNo;

test('регистрация и вход', async () => {
  let r = await student('/api/auth/register', { body: { name: 'Айгерим', email: 'a@example.com', phone: '+7 700 000 00 00', password: 'password1' } });
  assert.equal(r.status, 200);
  r = await student('/api/me');
  assert.equal(r.data.user.name, 'Айгерим');
  assert.equal(r.data.user.hasAccess, false);
  r = await teacher('/api/auth/register', { body: { name: 'Учитель', email: 'teacher@example.com', password: 'password1' } });
  assert.equal(r.status, 200);
  r = await client()('/api/auth/login', { body: { email: 'a@example.com', password: 'wrong-pass' } });
  assert.equal(r.status, 401);
});

test('верные ответы не уходят в браузер', async () => {
  const r = await student('/api/config');
  assert.equal(r.data.modules[0].questions[0].options.length, 4);
  assert.equal(JSON.stringify(r.data).includes(MODULES[0].q[0][3]), false, 'объяснение не должно быть в конфиге');
  assert.equal(r.data.modules[2].questions, null, 'платный модуль закрыт');
});

test('бесплатный модуль: проверка и попытка', async () => {
  const right = MODULES[0].q[0][2];
  let r = await student('/api/modules/0/check', { body: { q: 0, choice: right } });
  assert.equal(r.data.correct, true);
  const answers = MODULES[0].q.map((x, k) => (k === 0 ? x[2] : (x[2] + 1) % 4));
  r = await student('/api/modules/0/attempts', { body: { answers } });
  assert.equal(r.data.score, 1);
  assert.equal(r.data.total, MODULES[0].q.length);
  assert.equal(r.data.progress[0].tries, 1);
});

test('платный модуль закрыт без оплаты', async () => {
  const r = await student('/api/modules/5/check', { body: { q: 0, choice: 0 } });
  assert.equal(r.status, 402);
});

test('Kaspi: заказ, отметка ученика, подтверждение преподавателем', async () => {
  let r = await student('/api/orders', { body: { plan: 'p2', method: 'kaspi' } });
  assert.equal(r.status, 400, 'без номера Kaspi заказ не создаётся');
  r = await student('/api/admin/settings', { method: 'PUT', body: { kaspi_phone: '+7 777 000 00 00' } });
  assert.equal(r.status, 403, 'ученик не может менять настройки');
  r = await teacher('/api/admin/settings', { method: 'PUT', body: { kaspi_phone: '+7 777 000 00 00', kaspi_name: 'Учитель', prices: { p2: 15000 } } });
  assert.equal(r.status, 200);
  r = await student('/api/orders', { body: { plan: 'p2', method: 'kaspi' } });
  assert.equal(r.data.amount, 15000);
  const no = r.data.no;
  r = await student(`/api/orders/${no}/claim`, { body: {} });
  assert.equal(r.data.status, 'pending');
  r = await teacher(`/api/admin/orders/${no}/confirm`, { body: {} });
  assert.equal(r.data.status, 'paid');
  r = await student('/api/me');
  assert.equal(r.data.user.hasAccess, true);
  r = await student('/api/modules/5/check', { body: { q: 0, choice: 0 } });
  assert.equal(r.status, 200);
});

test('CloudPayments: подпись, сумма и оплата', async () => {
  let r = await student('/api/orders', { body: { plan: 'p1', method: 'card' } });
  orderNo = r.data.no;
  const before = (await student('/api/me')).data.user.accessUntil;
  const body = (amount, account = r.data.accountId) =>
    new URLSearchParams({ InvoiceId: orderNo, AccountId: account, Amount: String(amount), Currency: 'KZT', TransactionId: '123' }).toString();
  const sign = (b, secret = 'secret_test') => crypto.createHmac('sha256', secret).update(b).digest('base64');
  const hook = (kind, b, sig) => client()(`/api/payments/cloudpayments/${kind}`, { raw: b, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-HMAC': sig } });

  let h = await hook('pay', body(r.data.amount), sign(body(r.data.amount), 'wrong'));
  assert.equal(h.status, 401, 'чужая подпись отклоняется');
  h = await hook('check', body(1), sign(body(1)));
  assert.equal(h.data.code, 12, 'неверная сумма');
  h = await hook('check', body(r.data.amount, '999'), sign(body(r.data.amount, '999')));
  assert.equal(h.data.code, 11, 'чужой аккаунт');
  h = await hook('check', body(r.data.amount), sign(body(r.data.amount)));
  assert.equal(h.data.code, 0);
  h = await hook('pay', body(r.data.amount), sign(body(r.data.amount)));
  assert.equal(h.data.code, 0);
  r = await student('/api/orders/' + orderNo);
  assert.equal(r.data.status, 'paid');
  const after = (await student('/api/me')).data.user.accessUntil;
  assert.ok(after - before >= 29 * 864e5, 'доступ продлён на 30 дней');
  h = await hook('pay', body(r.data.amount), sign(body(r.data.amount)));
  assert.equal((await student('/api/me')).data.user.accessUntil, after, 'повторное уведомление не продлевает второй раз');
});

test('вопросы преподавателю и комментарии', async () => {
  let r = await student('/api/questions', { body: { text: 'Когда была Аныракайская битва?' } });
  const id = r.data.questions[0].id;
  r = await teacher('/api/admin/overview');
  assert.ok(r.data.questions.some((x) => x.id === id));
  const sid = r.data.students.find((s) => s.email === 'a@example.com').id;
  await teacher(`/api/admin/questions/${id}/answer`, { body: { answer: 'В 1729 году.' } });
  await teacher(`/api/admin/notes/${sid}`, { body: { text: 'Повторите модуль 1.' } });
  r = await student('/api/me');
  assert.equal(r.data.questions[0].answer, 'В 1729 году.');
  assert.equal(r.data.note.text, 'Повторите модуль 1.');
});

test('запросы не в JSON отклоняются', async () => {
  const r = await student('/api/questions', { raw: 'text=x', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(r.status, 415);
});

test('ИИ без ключа честно сообщает, что не настроен', async () => {
  const r = await student('/api/ai/chat', { body: { history: [{ role: 'user', content: 'Привет' }] } });
  assert.equal(r.status, 503);
});
