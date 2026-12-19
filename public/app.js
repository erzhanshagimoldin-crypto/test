'use strict';
{
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n || 0).toLocaleString('ru-RU') + ' ₸';
const dt = (t) => new Date(t).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const balls = (n) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? 'балл' : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? 'балла' : 'баллов'}`;
const ST = { new: 'Не оплачен', pending: 'Ждёт проверки', paid: 'Оплачен', rejected: 'Отклонён' };

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Ошибка сервера'), { status: res.status });
  return data;
}

let cfg = { plans: [], modules: [], kaspi: {}, cloudpayments: null, ai: false };
let me = { user: null, progress: {}, note: null, questions: [], order: null };

/* ---------- отрисовка ---------- */
function renderUser() {
  const u = me.user;
  $('userBox').innerHTML = u
    ? `<span class="small">${esc(u.name)}</span><button class="hbtn" id="logoutBtn">Выйти</button>`
    : '<button class="hbtn" data-login>Войти</button>';
  $('tnav').style.display = u?.isAdmin ? '' : 'none';
  $('teacher').hidden = !u?.isAdmin;
  $('progLocked').hidden = !!u;
  $('progWrap').hidden = !u;
}

function renderMods() {
  $('fq').textContent = cfg.modules.reduce((s, m) => s + m.n, 0);
  $('mods').innerHTML = cfg.modules.map((m) => {
    const r = me.progress[m.i];
    const pc = r ? Math.round(r.best * 100) : 0;
    const open = !!m.questions;
    const label = !me.user ? 'Войти и начать' : open ? (r ? 'Пройти ещё раз' : 'Начать тест') : 'Открыть доступ';
    return `<article class="mod"><span class="n">Модуль ${m.i + 1}</span><h3>${esc(m.t)}</h3><span class="per">${esc(m.p)}</span><p>${esc(m.d)}</p>
      <div class="bar" title="Лучший результат"><i style="width:${pc}%"></i></div>
      <span class="small muted">${r ? `Лучший результат ${pc}% · попыток: ${r.tries}` : `${m.n} вопроса в формате ЕНТ`}</span>
      <div class="row"><span class="tag ${m.free ? 'free' : open ? '' : 'lock'}">${m.free ? 'Бесплатно' : open ? 'Открыт' : 'По тарифу'}</span>
      <button class="${open || !me.user ? 'pri' : 'ghost'}" data-t="${m.i}">${label}</button></div></article>`;
  }).join('');
}

function renderPlans() {
  const o = me.order;
  const active = me.user?.hasAccess && me.user.accessUntil > Date.now();
  $('plans').innerHTML = cfg.plans.map((p) => {
    const mine = o && o.plan === p.k && o.status !== 'new';
    return `<div class="plan ${p.best ? 'best' : ''}">${p.best ? '<span class="tag lock" style="align-self:flex-start">Чаще выбирают</span>' : ''}
      <h3>${esc(p.n)}</h3><div class="price">${fmt(p.price)}</div><span class="muted small">${esc(p.per)}</span>
      <ul>${p.f.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
      ${mine ? `<span class="st ${esc(o.status)}" style="align-self:flex-start">${esc(ST[o.status])}</span>` : ''}
      <button class="${p.best ? 'pri' : 'ghost'}" data-p="${esc(p.k)}">${active ? 'Продлить' : 'Оплатить'}</button></div>`;
  }).join('');
  if (active) {
    const until = new Date(me.user.accessUntil).toLocaleDateString('ru-RU');
    $('plans').insertAdjacentHTML('afterbegin', `<p class="small" style="grid-column:1/-1;margin:0">Доступ открыт до ${esc(until)}.</p>`);
  }
}

function stats() {
  const done = Object.values(me.progress);
  if (!done.length) return null;
  const avg = cfg.modules.reduce((s, m) => s + (me.progress[m.i]?.last || 0), 0) / (cfg.modules.length || 1);
  return { avg, tested: done.reduce((s, r) => s + r.last, 0) / done.length, n: done.length };
}

function renderProg() {
  if (!me.user) return;
  const s = stats();
  if (s) {
    $('pred').innerHTML = `${Math.round(s.tested * 20)}<small> / 20</small>`;
    $('predTxt').textContent = `По ${s.n} из ${cfg.modules.length} пройденных модулей. Если остальные темы не повторять, ожидаемо около ${balls(Math.round(s.avg * 20))}.`;
  }
  $('accTxt').textContent = me.user.hasAccess ? 'Доступ к курсу открыт' : 'Открыты бесплатные модули';
  $('mrows').innerHTML = cfg.modules.map((m) => {
    const r = me.progress[m.i];
    const pc = r ? Math.round(r.last * 100) : 0;
    const col = !r ? '' : pc >= 80 ? 'var(--ok)' : pc < 50 ? 'var(--red)' : '';
    return `<div class="mrow"><span>${m.i + 1}. ${esc(m.t)}</span><div class="bar"><i style="width:${pc}%;${col ? 'background:' + col : ''}"></i></div><b style="color:${col || 'inherit'}">${r ? pc + '%' : '—'}</b></div>`;
  }).join('');
  $('tNote').innerHTML = me.note?.text ? `<div class="note">${esc(me.note.text)}</div>` : '<span class="muted small">Пока комментариев нет.</span>';
  $('qList').innerHTML = me.questions.map((x) =>
    `<div class="qa"><div>${esc(x.text)}</div>${x.answer ? `<div class="a">Ответ: ${esc(x.answer)}</div>` : '<div class="small muted">Ждёт ответа</div>'}</div>`
  ).join('');
}

function renderAll() { renderUser(); renderMods(); renderPlans(); renderProg(); }

async function refresh() {
  [cfg, me] = await Promise.all([api('/api/config'), api('/api/me')]);
  if (!me.user) me = { user: null, progress: {}, note: null, questions: [], order: null };
  renderAll();
  if (me.user?.isAdmin) loadAdmin();
}

/* ---------- вход и регистрация ---------- */
let authMode = 'login';
let afterLogin = null;
function openAuth(then) {
  afterLogin = then || null;
  setAuthMode('login');
  $('authErr').textContent = '';
  $('authDlg').showModal();
}
function setAuthMode(m) {
  authMode = m;
  for (const b of document.querySelectorAll('[data-tab]')) b.setAttribute('aria-selected', b.dataset.tab === m);
  $('regFields').hidden = m !== 'register';
  $('aName').required = m === 'register';
  $('aPass').autocomplete = m === 'register' ? 'new-password' : 'current-password';
  $('authSubmit').textContent = m === 'register' ? 'Создать аккаунт' : 'Войти';
}
$('authDlg').addEventListener('click', (e) => {
  const t = e.target.closest('[data-tab]');
  if (t) setAuthMode(t.dataset.tab);
});
$('authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('authErr').textContent = '';
  const body = { email: $('aEmail').value, password: $('aPass').value };
  if (authMode === 'register') Object.assign(body, { name: $('aName').value, phone: $('aPhone').value });
  try {
    await api('/api/auth/' + authMode, { body });
    $('authDlg').close();
    $('aPass').value = '';
    await refresh();
    const f = afterLogin;
    afterLogin = null;
    if (f) f();
  } catch (err) {
    $('authErr').textContent = err.message;
  }
});

/* ---------- тест ---------- */
let T = null;
function openTest(i) {
  const m = cfg.modules[i];
  if (!me.user) return openAuth(() => openTest(i));
  if (!m.questions) { location.hash = 'tariffs'; return; }
  T = { i, k: 0, sel: null, res: null, ok: 0, answers: [], wrong: [], final: null };
  drawTest();
  $('testDlg').showModal();
}
function drawTest() {
  const m = cfg.modules[T.i];
  const n = m.questions.length;
  const close = '<button class="x" data-close aria-label="Закрыть">✕</button>';
  if (T.final) {
    const f = T.final, pc = Math.round((f.score / f.total) * 100);
    $('testBody').innerHTML = `<div class="top"><h3>${esc(m.t)}</h3>${close}</div>
      <div class="score" style="margin:8px 0"><div class="big">${f.score}<small> / ${f.total}</small></div>
      <span>${pc >= 80 ? 'Отлично! Тема усвоена.' : pc >= 50 ? 'Неплохо, но стоит повторить ошибки.' : 'Тему нужно повторить.'}</span></div>
      ${T.wrong.length ? `<h3 style="margin-top:16px">Повторите</h3>${T.wrong.map((w) => `<div class="note">${esc(w)}</div>`).join('')}` : ''}
      <div style="display:flex;gap:10px;margin-top:16px;flex-wrap:wrap"><button class="pri" data-retry>Ещё раз</button><button class="ghost" data-close>Готово</button></div>`;
    return;
  }
  const q = m.questions[T.k];
  const opts = q.options.map((x, j) => {
    let cl = '';
    if (T.res) { if (j === T.res.right) cl = 'right'; else if (j === T.sel) cl = 'wrong'; }
    else if (j === T.sel) cl = 'sel';
    return `<button class="opt ${cl}" data-o="${j}" ${T.res ? 'disabled' : ''}>${'ABCD'[j]}) ${esc(x)}</button>`;
  }).join('');
  $('testBody').innerHTML = `<div class="top"><span class="small muted">Модуль ${T.i + 1} · вопрос ${T.k + 1} из ${n}</span>${close}</div>
    <div class="steps">${m.questions.map((_, j) => `<i class="${j < T.k ? 'on' : ''}"></i>`).join('')}</div>
    <h3>${esc(q.text)}</h3><div class="opts">${opts}</div>
    ${T.res ? `<div class="expl">${esc(T.res.explanation)}</div>` : ''}
    <p class="err" id="testErr"></p>
    <div>${T.res ? `<button class="pri" data-next>${T.k + 1 < n ? 'Следующий вопрос' : 'Результат'}</button>` : `<button class="pri" data-check ${T.sel == null ? 'disabled' : ''}>Проверить</button>`}</div>`;
}
$('testBody').addEventListener('click', async (ev) => {
  const b = ev.target.closest('button');
  if (!b) return;
  if (b.dataset.close != null) return $('testDlg').close();
  if (b.dataset.retry != null) return openTest(T.i);
  if (b.dataset.o != null) { T.sel = +b.dataset.o; return drawTest(); }
  try {
    if (b.dataset.check != null) {
      b.disabled = true;
      T.res = await api(`/api/modules/${T.i}/check`, { body: { q: T.k, choice: T.sel } });
      T.answers[T.k] = T.sel;
      if (T.res.correct) T.ok++; else T.wrong.push(T.res.explanation);
      return drawTest();
    }
    if (b.dataset.next != null) {
      if (T.k + 1 < cfg.modules[T.i].questions.length) { T.k++; T.sel = null; T.res = null; return drawTest(); }
      b.disabled = true;
      const r = await api(`/api/modules/${T.i}/attempts`, { body: { answers: T.answers } });
      T.final = r;
      me.progress = r.progress;
      renderMods(); renderProg();
      drawTest();
    }
  } catch (err) {
    b.disabled = false;
    $('testErr').textContent = err.message;
  }
});

/* ---------- оплата ---------- */
let P = null;
let poll = null;
function openPay(k) {
  if (!me.user) return openAuth(() => openPay(k));
  P = { plan: cfg.plans.find((p) => p.k === k), step: 'method', order: null, err: '' };
  drawPay();
  $('payDlg').showModal();
}
function drawPay() {
  const p = P.plan;
  const top = `<div class="top"><h3>Тариф «${esc(p.n)}» · ${fmt(p.price)}</h3><button class="x" data-close aria-label="Закрыть">✕</button></div>`;
  const err = `<p class="err">${esc(P.err)}</p>`;
  if (P.step === 'method') {
    const card = cfg.cloudpayments, kaspi = cfg.kaspi.phone;
    $('payBody').innerHTML = top + `<p>Как удобнее оплатить?</p><div class="methods">
      ${card ? '<button data-m="card">Картой онлайн<small>Visa, Mastercard. Доступ откроется сразу после оплаты.</small></button>' : ''}
      ${kaspi ? '<button data-m="kaspi">Переводом на Kaspi<small>Доступ откроется после проверки перевода преподавателем.</small></button>' : ''}
      </div>${!card && !kaspi ? '<p class="muted">Оплата пока не настроена. Напишите вопрос преподавателю.</p>' : ''}` + err;
    return;
  }
  if (P.step === 'kaspi') {
    const o = P.order;
    $('payBody').innerHTML = top + `<p>Переведите сумму в Kaspi по номеру телефона и укажите номер заказа в комментарии к переводу.</p>
      <div class="req"><div><span>Номер заказа</span><b>${esc(o.no)}</b></div><div><span>Сумма</span><b>${fmt(o.amount)}</b></div>
      <div><span>Kaspi, номер</span><b>${esc(cfg.kaspi.phone)}</b></div><div><span>Получатель</span><b>${esc(cfg.kaspi.name || '—')}</b></div></div>
      <button class="ghost" data-copy style="width:100%">Скопировать номер Kaspi</button>
      <button class="pri" data-claim style="margin-top:10px;width:100%">Я оплатил(а)</button>` + err;
    return;
  }
  if (P.step === 'card') {
    $('payBody').innerHTML = top + '<p>Открываем окно оплаты…</p>' + err;
    return;
  }
  const s = P.order?.status || 'pending';
  const txt = {
    paid: 'Оплата прошла — все модули открыты. Удачи на ЕНТ!',
    pending: P.order?.method === 'card' ? 'Ждём подтверждение от банка, обычно это занимает несколько секунд.' : 'Отметка об оплате получена. Как только преподаватель увидит перевод, модули откроются сами — страницу обновлять не нужно.',
    rejected: 'Перевод не найден. Проверьте сумму и номер заказа или напишите вопрос преподавателю.',
    new: 'Оплата не завершена. Можно попробовать снова.',
  }[s];
  $('payBody').innerHTML = top + `<div class="req"><div><span>Заказ</span><b>${esc(P.order?.no || '')}</b></div><div><span>Статус</span><span class="st ${esc(s)}">${esc(ST[s])}</span></div></div>
    <p>${txt}</p>${s === 'rejected' || s === 'new' ? '<button class="pri" data-again style="width:100%">Попробовать снова</button>' : '<button class="ghost" data-close style="width:100%">Понятно</button>'}` + err;
}

function watchOrder(no) {
  clearInterval(poll);
  let n = 0;
  poll = setInterval(async () => {
    n++;
    try {
      const o = await api('/api/orders/' + encodeURIComponent(no));
      if (P?.order?.no === no) { P.order = { ...P.order, ...o }; if ($('payDlg').open) drawPay(); }
      if (o.status === 'paid' || o.status === 'rejected') { clearInterval(poll); refresh(); }
    } catch { /* сеть — попробуем снова */ }
    if (n > 450) clearInterval(poll);
  }, 4000);
}

function loadScript(src) {
  return new Promise((ok, fail) => {
    if (document.querySelector(`script[src="${src}"]`)) return ok();
    const s = document.createElement('script');
    s.src = src; s.onload = ok; s.onerror = () => fail(new Error('Не удалось загрузить окно оплаты'));
    document.head.append(s);
  });
}

async function payByCard() {
  P.step = 'card'; drawPay();
  const o = await api('/api/orders', { body: { plan: P.plan.k, method: 'card' } });
  P.order = { ...o, status: 'new' };
  await loadScript('https://widget.cloudpayments.ru/bundles/cloudpayments.js');
  // Виджет CloudPayments: https://developers.cloudpayments.ru/#ustanovka-vidzheta
  const widget = new window.cp.CloudPayments();
  P.step = 'status'; P.order.status = 'pending';
  // Наше модальное окно перекрыло бы виджет, поэтому прячем его на время оплаты.
  $('payDlg').close();
  try {
    await widget.start({
      publicTerminalId: cfg.cloudpayments.publicId,
      paymentSchema: 'Single',
      description: o.description,
      amount: o.amount,
      currency: 'KZT',
      culture: 'ru-RU',
      externalId: o.no,
      userInfo: { accountId: o.accountId, email: o.email },
    });
  } catch { /* окно закрыто или оплата не прошла — статус всё равно сверим с сервером */ }
  // Доступ открывает только сервер по уведомлению CloudPayments, поэтому спрашиваем статус у него.
  drawPay();
  $('payDlg').showModal();
  watchOrder(o.no);
}

$('payBody').addEventListener('click', async (ev) => {
  const b = ev.target.closest('button');
  if (!b) return;
  if (b.dataset.close != null) return $('payDlg').close();
  P.err = '';
  try {
    if (b.dataset.m === 'card') return await payByCard();
    if (b.dataset.m === 'kaspi') {
      b.disabled = true;
      P.order = { ...(await api('/api/orders', { body: { plan: P.plan.k, method: 'kaspi' } })), status: 'new' };
      P.step = 'kaspi'; return drawPay();
    }
    if (b.dataset.copy != null) {
      try { await navigator.clipboard.writeText(cfg.kaspi.phone); b.textContent = 'Скопировано'; } catch { b.textContent = cfg.kaspi.phone; }
      return;
    }
    if (b.dataset.claim != null) {
      b.disabled = true;
      const r = await api(`/api/orders/${encodeURIComponent(P.order.no)}/claim`, { body: {} });
      P.order.status = r.status; P.step = 'status'; drawPay(); watchOrder(P.order.no); renderPlans();
      return;
    }
    if (b.dataset.again != null) { P.step = 'method'; P.order = null; return drawPay(); }
  } catch (err) {
    P.err = err.message;
    if (P.step === 'card') P.step = 'method';
    drawPay();
  }
});

/* ---------- вопросы преподавателю ---------- */
$('qForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('qText').value.trim();
  if (!text) return;
  try {
    const r = await api('/api/questions', { body: { text } });
    me.questions = r.questions; $('qText').value = ''; renderProg();
  } catch (err) { $('qList').insertAdjacentHTML('afterbegin', `<p class="err">${esc(err.message)}</p>`); }
});

/* ---------- ИИ ---------- */
// Читает поток событий от сервера и вызывает onText с полным текстом ответа.
async function streamAI(path, body, onText) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
  if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || 'Ошибка сервера'); }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', text = '', error = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
      const ev = /^event: (.*)$/m.exec(chunk)?.[1];
      const data = /^data: (.*)$/m.exec(chunk)?.[1];
      if (!data) continue;
      const v = JSON.parse(data);
      if (ev === 'text') { text += v; onText(text); }
      if (ev === 'error') error = v;
    }
  }
  if (error) throw new Error(error);
  return text;
}

let chat = [];
let busy = false;
function addMsg(cls, t) {
  const d = document.createElement('div');
  d.className = 'msg ' + cls; d.textContent = t;
  $('aiLog').append(d); $('aiLog').scrollTop = 1e9;
  return d;
}
async function ask(t) {
  if (!t || busy) return;
  if (!me.user) { addMsg('b', 'Войдите в аккаунт, чтобы задать вопрос ИИ-репетитору.'); return openAuth(() => ask(t)); }
  if (!cfg.ai) return addMsg('b', 'ИИ-репетитор пока не подключён на сайте.');
  busy = true;
  addMsg('u', t);
  chat.push({ role: 'user', content: t });
  const out = addMsg('b', 'Думаю…');
  try {
    const text = await streamAI('/api/ai/chat', { history: chat }, (x) => { out.textContent = x; $('aiLog').scrollTop = 1e9; });
    chat.push({ role: 'assistant', content: text });
  } catch (err) {
    out.textContent = err.message; chat.pop();
  }
  busy = false;
  $('aiIn').focus();
}
function togglePanel(o) { $('aiPanel').classList.toggle('open', o); $('aiBtn').setAttribute('aria-expanded', o); if (o) $('aiIn').focus(); }
$('aiBtn').onclick = () => togglePanel(!$('aiPanel').classList.contains('open'));
$('aiX').onclick = () => togglePanel(false);
$('aiClr').onclick = () => { chat = []; $('aiLog').innerHTML = '<div class="msg b">Новый диалог. Спрашивайте!</div>'; };
$('aiForm').addEventListener('submit', (e) => { e.preventDefault(); const t = $('aiIn').value.trim(); $('aiIn').value = ''; ask(t); });
$('aiChips').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) ask(b.textContent); });
$('aiFb').onclick = async () => {
  const o = $('aiFbOut');
  if (!stats()) { o.textContent = 'Сначала пройдите хотя бы один тест.'; return; }
  $('aiFb').disabled = true; o.textContent = 'Анализирую…';
  try { await streamAI('/api/ai/feedback', {}, (x) => { o.textContent = x; }); }
  catch (err) { o.textContent = err.message; }
  $('aiFb').disabled = false;
};

/* ---------- кабинет преподавателя ---------- */
let A = null;
async function loadAdmin() {
  try { A = await api('/api/admin/overview'); } catch { return; }
  const nm = cfg.modules;
  $('tOrdersEmpty').style.display = A.orders.length ? 'none' : '';
  $('tOrders').innerHTML = A.orders.map((o) => {
    const plan = cfg.plans.find((p) => p.k === o.plan);
    const canAct = o.status !== 'paid';
    return `<tr><td><b>${esc(o.no)}</b><br><span class="small">${esc(dt(o.created_at))}</span></td>
      <td>${esc(o.name)}<br><span class="small">${esc(o.phone)} · ${esc(o.email)}</span></td>
      <td>${esc(plan?.n || o.plan)}, ${esc(fmt(o.amount))}<br><span class="small">${o.method === 'card' ? 'Карта' : 'Kaspi'}</span></td>
      <td><span class="st ${esc(o.status)}">${esc(ST[o.status] || o.status)}</span></td>
      <td>${canAct ? `<button class="pri" data-ok="${esc(o.no)}">Подтвердить</button> <button class="ghost" data-no="${esc(o.no)}">Отклонить</button>` : ''}</td></tr>`;
  }).join('');
  $('tStudents').innerHTML = A.students.length ? A.students.map((s) => {
    const vals = Object.values(s.progress);
    const avg = vals.length ? vals.reduce((x, r) => x + r.last, 0) / vals.length : 0;
    const access = s.access_until > Date.now() ? `доступ до ${new Date(s.access_until).toLocaleDateString('ru-RU')}` : 'без тарифа';
    return `<div class="qa"><b>${esc(s.name)}</b> · ${esc(access)} · пройдено ${vals.length}/${nm.length}${vals.length ? ` · прогноз ${Math.round(avg * 20)}/20` : ''}
      <div class="small" style="opacity:.8">${esc(s.email)} ${esc(s.phone)}</div>
      <div class="small" style="opacity:.8">${nm.map((m) => s.progress[m.i] ? `${m.i + 1}: ${Math.round(s.progress[m.i].last * 100)}%` : '').filter(Boolean).join(' · ')}</div>
      <label for="n_${s.id}">Комментарий ученику</label><textarea id="n_${s.id}" rows="2">${esc(s.note)}</textarea>
      <button class="pri" style="margin-top:6px" data-note="${s.id}">Сохранить комментарий</button></div>`;
  }).join('') : '<p class="small" style="opacity:.75">Учеников пока нет.</p>';
  $('tQs').innerHTML = A.questions.length ? A.questions.map((x) => `<div class="qa"><b>${esc(x.name)}</b> · <span class="small">${esc(dt(x.created_at))}</span><div>${esc(x.text)}</div>
      <label for="a_${x.id}">Ответ</label><textarea id="a_${x.id}" rows="2">${esc(x.answer)}</textarea>
      <button class="pri" style="margin-top:6px" data-ans="${x.id}">${x.answer ? 'Изменить ответ' : 'Ответить'}</button></div>`).join('')
    : '<p class="small" style="opacity:.75">Вопросов пока нет.</p>';
  const st = A.settings;
  $('cPhone').value = st.kaspi_phone; $('cName').value = st.kaspi_name;
  $('cP1').value = st.prices.p1; $('cP2').value = st.prices.p2; $('cP3').value = st.prices.p3;
}
$('teacher').addEventListener('click', async (ev) => {
  const b = ev.target.closest('button[data-ok],button[data-no],button[data-note],button[data-ans]');
  if (!b) return;
  b.disabled = true;
  try {
    if (b.dataset.ok) await api(`/api/admin/orders/${encodeURIComponent(b.dataset.ok)}/confirm`, { body: {} });
    if (b.dataset.no) await api(`/api/admin/orders/${encodeURIComponent(b.dataset.no)}/reject`, { body: {} });
    if (b.dataset.note) await api(`/api/admin/notes/${b.dataset.note}`, { body: { text: $('n_' + b.dataset.note).value } });
    if (b.dataset.ans) await api(`/api/admin/questions/${b.dataset.ans}/answer`, { body: { answer: $('a_' + b.dataset.ans).value } });
    b.textContent = 'Готово';
    if (b.dataset.ok || b.dataset.no) loadAdmin();
  } catch (err) { b.textContent = err.message; }
  b.disabled = false;
});
$('cfgForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/admin/settings', { method: 'PUT', body: {
      kaspi_phone: $('cPhone').value, kaspi_name: $('cName').value,
      prices: { p1: $('cP1').value, p2: $('cP2').value, p3: $('cP3').value },
    } });
    $('cfgMsg').textContent = 'Сохранено';
    refresh();
  } catch (err) { $('cfgMsg').textContent = err.message; }
});

/* ---------- общие клики ---------- */
document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-t],[data-p],[data-login],#logoutBtn');
  if (!b) return;
  if (b.id === 'logoutBtn') { await api('/api/auth/logout', { body: {} }); clearInterval(poll); P = null; $('aiClr').click(); togglePanel(false); return refresh(); }
  if (b.dataset.login != null) return openAuth();
  if (b.dataset.t != null) return openTest(+b.dataset.t);
  if (b.dataset.p != null) return openPay(b.dataset.p);
});
for (const d of ['authDlg', 'testDlg', 'payDlg']) {
  $(d).addEventListener('click', (e) => { if (e.target === $(d) || e.target.closest('[data-close]')?.closest('#authDlg')) $(d).close(); });
}
$('payDlg').addEventListener('close', () => { if (P?.order?.status === 'pending') renderPlans(); });

refresh().catch(() => { $('mods').innerHTML = '<p class="err">Не удалось загрузить курс. Обновите страницу.</p>'; });
// Пока заказ ждёт подтверждения, периодически проверяем статус.
setInterval(() => { if (me.order?.status === 'pending') refresh(); }, 30000);
}
