'use strict';
const path = require('node:path');
const express = require('express');
const { MODULES, PLANS } = require('./course');
const { hashPassword, checkPassword, makeAuth } = require('./auth');
const { makePayments, newOrderNo } = require('./payments');
const ai = require('./ai');

const ALMATY_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' });

function createApp(db) {
  const app = express();
  const auth = makeAuth(db);
  const pay = makePayments(db);
  const q = (sql) => db.prepare(sql);

  // ---------- настройки преподавателя ----------
  const getSetting = q('SELECT value FROM settings WHERE key = ?');
  const putSetting = q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const setting = (k, d = '') => getSetting.get(k)?.value ?? d;
  const price = (plan) => Number(setting('price_' + plan.k, String(plan.def)));
  const plansOut = () => PLANS.map((p) => ({ k: p.k, n: p.n, per: p.per, f: p.f, best: !!p.best, price: price(p) }));

  // ---------- общие запросы ----------
  const hasAccess = (u) => !!u && (u.isAdmin || u.access_until > Date.now());
  const moduleOpen = (u, i) => !!MODULES[i]?.free || hasAccess(u);
  const attemptsOf = q('SELECT module, score, total, created_at FROM attempts WHERE user_id = ? ORDER BY created_at');
  function progress(userId) {
    const out = {};
    for (const a of attemptsOf.all(userId)) {
      const v = a.score / a.total;
      const r = out[a.module] || { best: 0, tries: 0 };
      out[a.module] = { best: Math.max(r.best, v), last: v, tries: r.tries + 1, at: a.created_at };
    }
    return out;
  }
  function progressText(userId) {
    const p = progress(userId);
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
  app.post('/api/payments/cloudpayments/:kind', express.raw({ type: '*/*', limit: '64kb' }), (req, res) => {
    const kind = req.params.kind;
    if (!['check', 'pay', 'fail'].includes(kind)) return res.status(404).end();
    try {
      const r = pay.handleCloudPayments(kind, req.body, req.headers);
      res.status(r.status).json(r.body);
    } catch (e) {
      console.error('CloudPayments webhook error:', e);
      res.status(500).json({ code: 13 });
    }
  });

  app.use(express.json({ limit: '64kb' }));
  app.use(auth.loadUser);
  // Все изменяющие запросы к API принимаются только как JSON: это закрывает подделку запросов с чужих сайтов.
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET' && !req.is('application/json')) return res.status(415).json({ error: 'Нужен JSON' });
    next();
  });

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
  app.get('/api/config', (req, res) => {
    res.json({
      plans: plansOut(),
      modules: MODULES.map((m, i) => ({
        i, t: m.t, p: m.p, d: m.d, free: !!m.free, n: m.q.length,
        questions: moduleOpen(req.user, i) ? m.q.map(([text, options]) => ({ text, options })) : null,
      })),
      kaspi: { phone: setting('kaspi_phone'), name: setting('kaspi_name') },
      cloudpayments: process.env.CLOUDPAYMENTS_PUBLIC_ID ? { publicId: process.env.CLOUDPAYMENTS_PUBLIC_ID } : null,
      ai: ai.aiEnabled(),
    });
  });

  // ---------- аккаунт ----------
  const findUserByEmail = q('SELECT * FROM users WHERE email = ?');
  const insertUser = q('INSERT INTO users (email, name, phone, pass_hash, created_at) VALUES (?, ?, ?, ?, ?)');

  app.post('/api/auth/register', throttle, (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const name = String(req.body.name || '').trim().slice(0, 80);
    const phone = String(req.body.phone || '').trim().slice(0, 30);
    const password = String(req.body.password || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Проверьте email' });
    if (!name) return res.status(400).json({ error: 'Укажите имя' });
    if (password.length < 8) return res.status(400).json({ error: 'Пароль — не короче 8 символов' });
    if (findUserByEmail.get(email)) return res.status(409).json({ error: 'Этот email уже зарегистрирован' });
    const r = insertUser.run(email, name, phone, hashPassword(password), Date.now());
    auth.startSession(res, Number(r.lastInsertRowid));
    res.json({ ok: true });
  });

  app.post('/api/auth/login', throttle, (req, res) => {
    const u = findUserByEmail.get(String(req.body.email || '').trim().toLowerCase());
    if (!u || !checkPassword(String(req.body.password || ''), u.pass_hash)) {
      return res.status(401).json({ error: 'Неверный email или пароль' });
    }
    auth.startSession(res, u.id);
    res.json({ ok: true });
  });

  app.post('/api/auth/logout', (req, res) => {
    auth.endSession(req, res);
    res.json({ ok: true });
  });

  const lastOrder = q('SELECT no, plan, amount, method, status, created_at, paid_at FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 1');
  const noteOf = q('SELECT text, updated_at FROM notes WHERE user_id = ?');
  const myQuestions = q('SELECT id, text, answer, created_at, answered_at FROM questions WHERE user_id = ? ORDER BY id DESC LIMIT 50');

  app.get('/api/me', (req, res) => {
    const u = req.user;
    if (!u) return res.json({ user: null });
    res.json({
      user: { name: u.name, email: u.email, phone: u.phone, isAdmin: u.isAdmin, accessUntil: u.access_until, hasAccess: hasAccess(u) },
      progress: progress(u.id),
      note: noteOf.get(u.id) || null,
      questions: myQuestions.all(u.id),
      order: lastOrder.get(u.id) || null,
    });
  });

  // ---------- тесты ----------
  const insertAttempt = q('INSERT INTO attempts (user_id, module, score, total, answers, created_at) VALUES (?, ?, ?, ?, ?, ?)');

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
  app.post('/api/modules/:i/attempts', auth.requireUser, (req, res) => {
    const i = moduleFor(req, res);
    if (i == null) return;
    const qs = MODULES[i].q;
    const answers = Array.isArray(req.body.answers) ? req.body.answers.slice(0, qs.length).map(Number) : [];
    if (answers.length !== qs.length) return res.status(400).json({ error: 'Ответьте на все вопросы' });
    const score = answers.filter((a, k) => a === qs[k][2]).length;
    insertAttempt.run(req.user.id, i, score, qs.length, JSON.stringify(answers), Date.now());
    res.json({ score, total: qs.length, progress: progress(req.user.id) });
  });

  // ---------- заказы ----------
  const insertOrder = q('INSERT INTO orders (no, user_id, plan, amount, method, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const orderByNo = q('SELECT * FROM orders WHERE no = ?');
  const claimOrder = q("UPDATE orders SET status = 'pending' WHERE id = ? AND status IN ('new', 'rejected')");

  app.post('/api/orders', auth.requireUser, (req, res) => {
    const plan = PLANS.find((p) => p.k === req.body.plan);
    const method = req.body.method;
    if (!plan) return res.status(400).json({ error: 'Нет такого тарифа' });
    if (method === 'card' && !process.env.CLOUDPAYMENTS_PUBLIC_ID) return res.status(400).json({ error: 'Оплата картой не настроена' });
    if (method === 'kaspi' && !setting('kaspi_phone')) return res.status(400).json({ error: 'Преподаватель ещё не указал номер Kaspi' });
    if (method !== 'card' && method !== 'kaspi') return res.status(400).json({ error: 'Выберите способ оплаты' });
    const no = newOrderNo();
    insertOrder.run(no, req.user.id, plan.k, price(plan), method, 'new', Date.now());
    res.json({ no, amount: price(plan), plan: plan.k, method, accountId: String(req.user.id), email: req.user.email, description: `Курс «Шежіре», тариф «${plan.n}»` });
  });

  // Ученик сообщает, что перевёл деньги на Kaspi.
  app.post('/api/orders/:no/claim', auth.requireUser, (req, res) => {
    const o = orderByNo.get(req.params.no);
    if (!o || o.user_id !== req.user.id) return res.status(404).json({ error: 'Заказ не найден' });
    if (o.method !== 'kaspi') return res.status(400).json({ error: 'Этот заказ оплачивается картой' });
    claimOrder.run(o.id);
    res.json({ status: orderByNo.get(o.no).status });
  });

  app.get('/api/orders/:no', auth.requireUser, (req, res) => {
    const o = orderByNo.get(req.params.no);
    if (!o || o.user_id !== req.user.id) return res.status(404).json({ error: 'Заказ не найден' });
    res.json({ no: o.no, status: o.status, amount: o.amount, plan: o.plan, method: o.method });
  });

  // ---------- вопросы преподавателю ----------
  const insertQuestion = q('INSERT INTO questions (user_id, text, created_at) VALUES (?, ?, ?)');
  app.post('/api/questions', auth.requireUser, (req, res) => {
    const text = String(req.body.text || '').trim().slice(0, 2000);
    if (!text) return res.status(400).json({ error: 'Напишите вопрос' });
    insertQuestion.run(req.user.id, text, Date.now());
    res.json({ questions: myQuestions.all(req.user.id) });
  });

  // ---------- ИИ ----------
  const usage = q('SELECT count FROM ai_usage WHERE user_id = ? AND day = ?');
  const bump = q('INSERT INTO ai_usage (user_id, day, count) VALUES (?, ?, 1) ON CONFLICT(user_id, day) DO UPDATE SET count = count + 1');
  function aiGate(req, res, next) {
    if (!ai.aiEnabled()) return res.status(503).json({ error: 'ИИ-репетитор пока не настроен' });
    const day = ALMATY_DAY.format(new Date());
    const limit = Number(hasAccess(req.user) ? process.env.AI_DAILY_LIMIT_PAID || 100 : process.env.AI_DAILY_LIMIT_FREE || 15);
    if ((usage.get(req.user.id, day)?.count || 0) >= limit) {
      return res.status(429).json({ error: `Лимит на сегодня — ${limit} сообщений. Возвращайтесь завтра${hasAccess(req.user) ? '' : ' или оформите тариф'}.` });
    }
    bump.run(req.user.id, day);
    next();
  }

  app.post('/api/ai/chat', auth.requireUser, (req, res, next) => {
    const history = ai.cleanHistory(req.body.history);
    if (!history) return res.status(400).json({ error: 'Пустое сообщение' });
    req.history = history;
    next();
  }, aiGate, (req, res) => ai.streamReply(res, { progressText: progressText(req.user.id), history: req.history, mode: 'chat' }));

  app.post('/api/ai/feedback', auth.requireUser, (req, res, next) => {
    if (!Object.keys(progress(req.user.id)).length) return res.status(400).json({ error: 'Сначала пройдите хотя бы один тест' });
    next();
  }, aiGate, (req, res) => ai.streamReply(res, { progressText: progressText(req.user.id), mode: 'feedback' }));

  // ---------- кабинет преподавателя ----------
  const admin = express.Router();
  admin.use(auth.requireUser, auth.requireAdmin);

  const allOrders = q(`SELECT o.no, o.plan, o.amount, o.method, o.status, o.created_at, o.paid_at, o.provider_tx,
      u.id AS user_id, u.name, u.email, u.phone
    FROM orders o JOIN users u ON u.id = o.user_id WHERE o.status != 'new' OR o.created_at > ? ORDER BY o.id DESC LIMIT 300`);
  const allStudents = q('SELECT id, name, email, phone, access_until, created_at FROM users ORDER BY id DESC LIMIT 500');
  const allNotes = q('SELECT user_id, text FROM notes');
  const allQuestions = q('SELECT qu.id, qu.text, qu.answer, qu.created_at, u.name FROM questions qu JOIN users u ON u.id = qu.user_id ORDER BY (qu.answer = \'\') DESC, qu.id DESC LIMIT 200');

  admin.get('/overview', (req, res) => {
    const notes = Object.fromEntries(allNotes.all().map((n) => [n.user_id, n.text]));
    res.json({
      orders: allOrders.all(Date.now() - 864e5),
      students: allStudents.all().map((s) => ({ ...s, progress: progress(s.id), note: notes[s.id] || '' })),
      questions: allQuestions.all(),
      settings: {
        kaspi_phone: setting('kaspi_phone'),
        kaspi_name: setting('kaspi_name'),
        prices: Object.fromEntries(PLANS.map((p) => [p.k, price(p)])),
      },
    });
  });

  admin.post('/orders/:no/:action', (req, res) => {
    const o = orderByNo.get(req.params.no);
    if (!o) return res.status(404).json({ error: 'Заказ не найден' });
    if (req.params.action === 'confirm') pay.markPaid(o, 'manual');
    else if (req.params.action === 'reject') pay.reject(o);
    else return res.status(404).end();
    res.json({ status: orderByNo.get(o.no).status });
  });

  const upsertNote = q('INSERT INTO notes (user_id, text, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at');
  admin.post('/notes/:userId', (req, res) => {
    upsertNote.run(Number(req.params.userId), String(req.body.text || '').slice(0, 4000), Date.now());
    res.json({ ok: true });
  });

  const answerQuestion = q('UPDATE questions SET answer = ?, answered_at = ? WHERE id = ?');
  admin.post('/questions/:id/answer', (req, res) => {
    answerQuestion.run(String(req.body.answer || '').slice(0, 4000), Date.now(), Number(req.params.id));
    res.json({ ok: true });
  });

  admin.put('/settings', (req, res) => {
    const b = req.body;
    putSetting.run('kaspi_phone', String(b.kaspi_phone || '').slice(0, 30));
    putSetting.run('kaspi_name', String(b.kaspi_name || '').slice(0, 80));
    for (const p of PLANS) {
      const v = Math.round(Number(b.prices?.[p.k]));
      if (Number.isFinite(v) && v > 0) putSetting.run('price_' + p.k, String(v));
    }
    res.json({ ok: true });
  });

  app.use('/api/admin', admin);
  app.use('/api', (req, res) => res.status(404).json({ error: 'Не найдено' }));

  app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));
  return app;
}

module.exports = { createApp };
