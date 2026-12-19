'use strict';
// Оплата: картой через CloudPayments (принимает KZT) и переводом на Kaspi с ручным подтверждением.
// Документация CloudPayments: https://developers.cloudpayments.ru/
const crypto = require('node:crypto');
const { ACCESS_DAYS } = require('./course');

function newOrderNo() {
  return 'SH-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

// CloudPayments подписывает каждое уведомление: заголовок Content-HMAC =
// base64(HMAC-SHA256(тело запроса как есть, API Secret)).
function verifyCloudPaymentsHmac(rawBody, header, secret) {
  if (!secret || !header || !rawBody) return false;
  const want = crypto.createHmac('sha256', secret).update(rawBody).digest();
  let got;
  try {
    got = Buffer.from(String(header), 'base64');
  } catch {
    return false;
  }
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function parseNotification(rawBody, contentType = '') {
  const text = rawBody.toString('utf8');
  if (contentType.includes('application/json')) return JSON.parse(text);
  return Object.fromEntries(new URLSearchParams(text));
}

function makePayments(db) {
  // Отмечает заказ оплаченным и продлевает доступ. Повторный вызов ничего не меняет.
  async function markPaid(order, tx = null) {
    return db.tx(async (c) => {
      const now = Date.now();
      const upd = await c.query(
        "UPDATE orders SET status = 'paid', provider_tx = COALESCE($1, provider_tx), paid_at = $2 WHERE id = $3 AND status <> 'paid'",
        [tx, now, order.id]
      );
      if (!upd.rowCount) return false;
      await c.query('UPDATE users SET access_until = GREATEST(access_until, $1) + $2 WHERE id = $3', [now, ACCESS_DAYS * 864e5, order.user_id]);
      return true;
    });
  }

  async function reject(order) {
    const r = await db.run("UPDATE orders SET status = 'rejected' WHERE id = $1 AND status <> 'paid'", [order.id]);
    return r.rowCount > 0;
  }

  // Обработчик уведомлений CloudPayments: kind = check | pay | fail.
  // Коды ответа: 0 — принято, 10 — неизвестный заказ, 11 — чужой заказ, 12 — неверная сумма, 13 — нельзя принять.
  async function handleCloudPayments(kind, rawBody, headers) {
    const secret = process.env.CLOUDPAYMENTS_API_SECRET;
    if (!verifyCloudPaymentsHmac(rawBody, headers['content-hmac'], secret)) return { status: 401, body: { code: 13 } };
    const n = parseNotification(rawBody, headers['content-type']);
    const order = await db.get('SELECT * FROM orders WHERE no = $1', [String(n.InvoiceId || '')]);
    if (!order) return { status: 200, body: { code: 10 } };
    if (String(n.AccountId || '') !== String(order.user_id)) return { status: 200, body: { code: 11 } };
    if (Math.round(Number(n.Amount)) !== order.amount || (n.Currency && n.Currency !== 'KZT')) {
      return { status: 200, body: { code: 12 } };
    }
    if (kind === 'check') return { status: 200, body: { code: order.status === 'paid' || order.status === 'rejected' ? 13 : 0 } };
    if (kind === 'pay') await markPaid(order, String(n.TransactionId || ''));
    return { status: 200, body: { code: 0 } };
  }

  return { markPaid, reject, handleCloudPayments };
}

module.exports = { makePayments, newOrderNo, verifyCloudPaymentsHmac, parseNotification };
