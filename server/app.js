'use strict';
const path = require('node:path');
const express = require('express');
const { MODULES, PLANS } = require('./course');
const { hashPassword, checkPassword, makeAuth } = require('./auth');
const { makePayments, newOrderNo } = require('./payments');
const ai = require('./ai');

const ALMATY_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' });
// Express 4 не ловит ошибки async-обработчиков сам — передаём их в next().
const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function createApp(db) {
  const app = express();
  const auth = makeAuth(db);
  const pay = makePayments(db);

  // ---------- настройки преподавателя ----------
  async function settings() {
    const rows = await db.all('SELECT key, value FROM settings');
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }
  const putSetting = (k, v) =>
    db.run('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [k, v]);
  const price = (st, plan) => Number(st['price_' + plan.k] ?? plan.def);
  const plansOut = (st) => PLANS.map((p) => ({ k: p.k, n: p.n, per: p.per, f: p.f, best: !!p.best, price: price(st, p) }));

  // ---------- общие запросы ----------
  const hasAccess = (u) => !!u && (u.isAdmin || u.access_until > Date.now());
  const moduleOpen = (u, i) => !!MODULES[i]?.free || hasAccess(u);

  function buildProgress(attempts) {
    const out = {};
    for (const a of attempts) {
      const v = a.score / a.total;
      const r = out[a.module] || { best: 0, tries: 0 };
      out[a.module] = { best: Math.max(r.best, v), last: v, tries: r.tries + 1, at: a.created_at };
    }
    return out;
  }
  const progress = async (userId) =>
    buildProgress(await db.all('SELECT module, score, total, created_at FROM attempts WHERE user_id = $1 ORDER BY created_at, id', [userId]));
  async function progressText(userId) {
    const p = await progress(userId);
    return MODULES.map((m, i) =>
      `${i + 1}. ${m.t}: ` +
      (p[i] ? `${Math.round(p[i].last * 100)}% (лучший ${Math.round(p[i].best * 100)}%, попыток ${p[i].tries})` : 'не пройден')
    ).join('\n');
  }

  // ---------- защита ----------
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Content-Security-Policy': [
        "default-src 'self'",
        "script-src 'self' https://widget.cloudpayments.ru",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        'font-src https://fonts.gstatic.com',
        "img-src 'self' data: https:",
        'frame-src https:',
        "connect-src 'self' https://*.cloudpayments.ru",
        "frame-ancestors 'none'",
      ].join('; '),
    });
    next();
  });

  // Уведомления CloudPayments нужны в «сыром» виде для проверки подписи — до разбора JSON.
  app.post('/api/payments/cloudpayments/:kind', express.raw({ type: '*/*', limit: '64kb' }), h(async (req, res) => {
    const kind = req.params.kind;
    if (!['check', 'pay', 'fail'].includes(kind)) return res.status(404).end();
    // На Vercel тело может прийти уже прочитанным.
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : '');
    const r = await pay.handleCloudPayments(kind, raw, req.headers);
    res.status(r.status).json(r.body);
  }));

  app.use(express.json({ limit: '64kb' }));
  app.use(auth.loadUser);
  // Все изменяющие запросы к API принимаются только как JSON: это закрывает подделку запросов с чужих сайтов.
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET' && !req.is('application/json')) return res.status(415).json({ error: 'Нужен JSON' });
    next();
  });

  // Ограничение попыток входа (в памяти одного экземпляра сервера).
  const loginTries = new Map();
  function throttle(req, res, next) {
    const key = req.ip;
    const now = Date.now();
    const t = (loginTries.get(key) || []).filter((x) => now - x < 15 * 60e3);
    if (t.length >= 10) return res.status(429).json({ error: 'Слишком много попыток. Подождите 15 минут.' });
    t.push(now);
    loginTries.set(key, t);
    next();
  }

  // ---------- публичные данные ----------
  app.get('/api/config', h(async (req, res) => {
    const st = await settings();
    res.json({
      plans: plansOut(st),
      modules: MODULES.map((m, i) => ({
        i, t: m.t, p: m.p, d: m.d, free: !!m.free, n: m.q.length,
        questions: moduleOpen(req.user, i) ? m.q.map(([text, options]) => ({ text, options })) : null,
      })),
      kaspi: { phone: st.kaspi_phone || '', name: st.kaspi_name || '' },
      cloudpayments: process.env.CLOUDPAYMENTS_PUBLIC_ID ? { publicId: process.env.CLOUDPAYMENTS_PUBLIC_ID } : null,
      ai: ai.aiEnabled(),
    });
  }));

  // ---------- аккаунт ----------
  const findUserByEmail = (email) => db.get('SELECT * FROM users WHERE email = $1', [email]);

  app.post('/api/auth/register', throttle, h(async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const name = String(req.body.name || '').trim().slice(0, 80);
    const phone = String(req.body.phone || '').trim().slice(0, 30);
    const password = String(req.body.password || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Проверьте email' });
    if (!name) return res.status(400).json({ error: 'Укажите имя' });
    if (password.length < 8) return res.status(400).json({ error: 'Пароль — не короче 8 символов' });
    const row = await db.get(
      'INSERT INTO users (email, name, phone, pass_hash, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (email) DO NOTHING RETURNING id',
      [email, name, phone, hashPassword(password), Date.now()]
    );
    if (!row) return res.status(409).json({ error: 'Этот email уже зарегистрирован' });
    await auth.startSession(res, row.id);
    res.json({ ok: true });
  }));

  app.post('/api/auth/login', throttle, h(async (req, res) => {
    const u = await findUserByEmail(String(req.body.email || '').trim().toLowerCase());
    if (!u || !checkPassword(String(req.body.password || ''), u.pass_hash)) {
      return res.status(401).json({ error: 'Неверный email или пароль' });
    }
    await auth.startSession(res, u.id);
    res.json({ ok: true });
  }));

  app.post('/api/auth/logout', h(async (req, res) => {
    await auth.endSession(req, res);
    res.json({ ok: true });
  }));

  const myQuestions = (userId) =>
    db.all('SELECT id, text, answer, created_at, answered_at FROM questions WHERE user_id = $1 ORDER BY id DESC LIMIT 50', [userId]);

  app.get('/api/me', h(async (req, res) => {
    const u = req.user;
    if (!u) return res.json({ user: null });
    const [prog, note, questions, order] = await Promise.all([
      progress(u.id),
      db.get('SELECT text, updated_at FROM notes WHERE user_id = $1', [u.id]),
      myQuestions(u.id),
      db.get('SELECT no, plan, amount, method, status, created_at, paid_at FROM orders WHERE user_id = $1 ORDER BY id DESC LIMIT 1', [u.id]),
    ]);
    res.json({
      user: { name: u.name, email: u.email, phone: u.phone, isAdmin: u.isAdmin, accessUntil: u.access_until, hasAccess: hasAccess(u) },
      progress: prog,
      note: note || null,
      questions,
      order: order || null,
    });
  }));

  // ---------- тесты ----------
  function moduleFor(req, res) {
    const i = Number(req.params.i);
    if (!Number.isInteger(i) || !MODULES[i]) return res.status(404).json({ error: 'Нет такого модуля' }), null;
    if (!moduleOpen(req.user, i)) return res.status(402).json({ error: 'Модуль открывается после оплаты тарифа' }), null;
    return i;
  }

  // Проверка одного ответа — чтобы ученик сразу видел объяснение.
  app.post('/api/modules/:i/check', auth.requireUser, (req, res) => {
    const i = moduleFor(req, res);
    if (i == null) return;
    const item = MODULES[i].q[Number(req.body.q)];
    if (!item) return res.status(400).json({ error: 'Нет такого вопроса' });
    res.json({ correct: Number(req.body.choice) === item[2], right: item[2], explanation: item[3] });
  });

  // Итог попытки: сервер сам пересчитывает баллы по ответам.
  app.post('/api/modules/:i/attempts', auth.requireUser, h(async (req, res) => {
    const i = moduleFor(req, res);
    if (i == null) return;
    const qs = MODULES[i].q;
    const answers = Array.isArray(req.body.answers) ? req.body.answers.slice(0, qs.length).map(Number) : [];
    if (answers.length !== qs.length) return res.status(400).json({ error: 'Ответьте на все вопросы' });
    const score = answers.filter((a, k) => a === qs[k][2]).length;
    await db.run('INSERT INTO attempts (user_id, module, score, total, answers, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [req.user.id, i, score, qs.length, JSON.stringify(answers), Date.now()]);
    res.json({ score, total: qs.length, progress: await progress(req.user.id) });
  }));

  // ---------- заказы ----------
  const orderByNo = (no) => db.get('SELECT * FROM orders WHERE no = $1', [no]);

  app.post('/api/orders', auth.requireUser, h(async (req, res) => {
    const plan = PLANS.find((p) => p.k === req.body.plan);
    const method = req.body.method;
    const st = await settings();
    if (!plan) return res.status(400).json({ error: 'Нет такого тарифа' });
    if (method !== 'card' && method !== 'kaspi') return res.status(400).json({ error: 'Выберите способ оплаты' });
    if (method === 'card' && !process.env.CLOUDPAYMENTS_PUBLIC_ID) return res.status(400).json({ error: 'Оплата картой не настроена' });
    if (method === 'kaspi' && !st.kaspi_phone) return res.status(400).json({ error: 'Преподаватель ещё не указал номер Kaspi' });
    const no = newOrderNo();
    const amount = price(st, plan);
    await db.run('INSERT INTO orders (no, user_id, plan, amount, method, status, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [no, req.user.id, plan.k, amount, method, 'new', Date.now()]);
    res.json({ no, amount, plan: plan.k, method, accountId: String(req.user.id), email: req.user.email, description: `Курс «Шежіре», тариф «${plan.n}»` });
  }));

  // Ученик сообщает, что перевёл деньги на Kaspi.
  app.post('/api/orders/:no/claim', auth.requireUser, h(async (req, res) => {
    const o = await orderByNo(req.params.no);
    if (!o || o.user_id !== req.user.id) return res.status(404).json({ error: 'Заказ не найден' });
    if (o.method !== 'kaspi') return res.status(400).json({ error: 'Этот заказ оплачивается картой' });
    await db.run("UPDATE orders SET status = 'pending' WHERE id = $1 AND status IN ('new', 'rejected')", [o.id]);
    res.json({ status: (await orderByNo(o.no)).status });
  }));

  app.get('/api/orders/:no', auth.requireUser, h(async (req, res) => {
    const o = await orderByNo(req.params.no);
    if (!o || o.user_id !== req.user.id) return res.status(404).json({ error: 'Заказ не найден' });
    res.json({ no: o.no, status: o.status, amount: o.amount, plan: o.plan, method: o.method });
  }));

  // ---------- вопросы преподавателю ----------
  app.post('/api/questions', auth.requireUser, h(async (req, res) => {
    const text = String(req.body.text || '').trim().slice(0, 2000);
    if (!text) return res.status(400).json({ error: 'Напишите вопрос' });
    await db.run('INSERT INTO questions (user_id, text, created_at) VALUES ($1, $2, $3)', [req.user.id, text, Date.now()]);
    res.json({ questions: await myQuestions(req.user.id) });
  }));

  // ---------- ИИ ----------
  const aiGate = h(async (req, res, next) => {
    if (!ai.aiEnabled()) return res.status(503).json({ error: 'ИИ-репетитор пока не настроен' });
    const day = ALMATY_DAY.format(new Date());
    const limit = Number(hasAccess(req.user) ? process.env.AI_DAILY_LIMIT_PAID || 100 : process.env.AI_DAILY_LIMIT_FREE || 15);
    // Счётчик увеличивается, только если лимит ещё не исчерпан — одним запросом, без гонок.
    const row = await db.get(
      `INSERT INTO ai_usage (user_id, day, count) VALUES ($1, $2, 1)
       ON CONFLICT (user_id, day) DO UPDATE SET count = ai_usage.count + 1 WHERE ai_usage.count < $3
       RETURNING count`,
      [req.user.id, day, limit]
    );
    if (!row) {
      return res.status(429).json({ error: `Лимит на сегодня — ${limit} сообщений. Возвращайтесь завтра${hasAccess(req.user) ? '' : ' или оформите тариф'}.` });
    }
    next();
  });

  app.post('/api/ai/chat', auth.requireUser, (req, res, next) => {
    const history = ai.cleanHistory(req.body.history);
    if (!history) return res.status(400).json({ error: 'Пустое сообщение' });
    req.history = history;
    next();
  }, aiGate, h(async (req, res) => ai.streamReply(res, { progressText: await progressText(req.user.id), history: req.history, mode: 'chat' })));

  app.post('/api/ai/feedback', auth.requireUser, h(async (req, res, next) => {
    if (!Object.keys(await progress(req.user.id)).length) return res.status(400).json({ error: 'Сначала пройдите хотя бы один тест' });
    next();
  }), aiGate, h(async (req, res) => ai.streamReply(res, { progressText: await progressText(req.user.id), mode: 'feedback' })));

  // ---------- кабинет преподавателя ----------
  const admin = express.Router();
  admin.use(auth.requireUser, auth.requireAdmin);

  admin.get('/overview', h(async (req, res) => {
    const [orders, students, notes, attempts, questions, st] = await Promise.all([
      db.all(`SELECT o.no, o.plan, o.amount, o.method, o.status, o.created_at, o.paid_at, o.provider_tx,
          u.id AS user_id, u.name, u.email, u.phone
        FROM orders o JOIN users u ON u.id = o.user_id
        WHERE o.status <> 'new' OR o.created_at > $1 ORDER BY o.id DESC LIMIT 300`, [Date.now() - 864e5]),
      db.all('SELECT id, name, email, phone, access_until, created_at FROM users ORDER BY id DESC LIMIT 500'),
      db.all('SELECT user_id, text FROM notes'),
      db.all('SELECT user_id, module, score, total, created_at FROM attempts ORDER BY created_at, id'),
      db.all(`SELECT qu.id, qu.text, qu.answer, qu.created_at, u.name FROM questions qu JOIN users u ON u.id = qu.user_id
        ORDER BY (qu.answer = '') DESC, qu.id DESC LIMIT 200`),
      settings(),
    ]);
    const noteBy = Object.fromEntries(notes.map((n) => [n.user_id, n.text]));
    const attemptsBy = {};
    for (const a of attempts) (attemptsBy[a.user_id] ||= []).push(a);
    res.json({
      orders,
      students: students.map((s) => ({ ...s, progress: buildProgress(attemptsBy[s.id] || []), note: noteBy[s.id] || '' })),
      questions,
      settings: {
        kaspi_phone: st.kaspi_phone || '',
        kaspi_name: st.kaspi_name || '',
        prices: Object.fromEntries(PLANS.map((p) => [p.k, price(st, p)])),
      },
    });
  }));

  admin.post('/orders/:no/:action', h(async (req, res) => {
    const o = await orderByNo(req.params.no);
    if (!o) return res.status(404).json({ error: 'Заказ не найден' });
    if (req.params.action === 'confirm') await pay.markPaid(o, 'manual');
    else if (req.params.action === 'reject') await pay.reject(o);
    else return res.status(404).end();
    res.json({ status: (await orderByNo(o.no)).status });
  }));

  admin.post('/notes/:userId', h(async (req, res) => {
    await db.run(
      'INSERT INTO notes (user_id, text, updated_at) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at',
      [Number(req.params.userId), String(req.body.text || '').slice(0, 4000), Date.now()]
    );
    res.json({ ok: true });
  }));

  admin.post('/questions/:id/answer', h(async (req, res) => {
    await db.run('UPDATE questions SET answer = $1, answered_at = $2 WHERE id = $3',
      [String(req.body.answer || '').slice(0, 4000), Date.now(), Number(req.params.id)]);
    res.json({ ok: true });
  }));

  admin.put('/settings', h(async (req, res) => {
    const b = req.body;
    await putSetting('kaspi_phone', String(b.kaspi_phone || '').slice(0, 30));
    await putSetting('kaspi_name', String(b.kaspi_name || '').slice(0, 80));
    for (const p of PLANS) {
      const v = Math.round(Number(b.prices?.[p.k]));
      if (Number.isFinite(v) && v > 0) await putSetting('price_' + p.k, String(v));
    }
    res.json({ ok: true });
  }));

  app.use('/api/admin', admin);
  app.use('/api', (req, res) => res.status(404).json({ error: 'Не найдено' }));

  app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error(err);
    if (res.headersSent) return res.end();
    res.status(500).json({ error: 'Ошибка сервера. Попробуйте ещё раз.' });
  });
  return app;
}

module.exports = { createApp };
