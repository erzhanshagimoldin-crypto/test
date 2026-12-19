# Шежіре — история Казахстана к ЕНТ

Сайт онлайн-курса по истории Казахстана для подготовки к ЕНТ.

- **Курс.** 10 модулей от каменного века до независимого Казахстана, 35 вопросов в формате ЕНТ с объяснением каждого ответа. Первые два модуля бесплатные после регистрации.
- **Оплата.** Картой онлайн через CloudPayments: доступ открывается сразу. Или переводом на Kaspi: преподаватель подтверждает перевод в кабинете. Одна оплата открывает все модули на 30 дней.
- **Успеваемость.** Прогноз балла из 20, результаты по модулям, разбор от ИИ, комментарии преподавателя, вопросы преподавателю.
- **ИИ-репетитор.** Чат в углу сайта на Claude API. Видит результаты ученика и подсказывает, что повторить.
- **Кабинет преподавателя.** Заказы, успеваемость учеников, ответы на вопросы, номер Kaspi и цены.

Стек: Node.js 22, Express, Postgres в [Supabase](https://supabase.com), хостинг на [Vercel](https://vercel.com), обычные HTML/CSS/JS без сборки.

## Запуск на своём компьютере

Нужен Node.js 22 и база Postgres: проект Supabase или локальный Postgres.

```bash
npm install
```

```bash
cp .env.example .env
```

Откройте `.env`: впишите строку подключения к базе в `DATABASE_URL`, свой email в `ADMIN_EMAILS`, а для ИИ — ключ `ANTHROPIC_API_KEY`. Таблицы создаются файлом `supabase/migrations/…_shezhire_initial_schema.sql` (в Supabase он уже применён).

```bash
npm run dev
```

Сайт откроется на http://localhost:3000. Зарегистрируйтесь с email из `ADMIN_EMAILS` — внизу страницы появится кабинет преподавателя. Укажите там номер Kaspi и цены.

Тесты создают отдельную базу `shezhire_test` в локальном Postgres:

```bash
TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres npm test
```

## Настройки (`.env`)

| Переменная | Что это |
|---|---|
| `ADMIN_EMAILS` | Email преподавателей через запятую |
| `ANTHROPIC_API_KEY` | Ключ Claude API для ИИ-репетитора. Без него чат пишет, что ИИ не подключён |
| `AI_MODEL` | Модель Claude, по умолчанию `claude-opus-5-5` |
| `OPENROUTER_API_KEY` | Ключ OpenRouter. Если задан, ИИ работает через OpenRouter вместо Claude API |
| `OPENROUTER_MODEL` | Модели OpenRouter через запятую (до трёх, первая основная). Если не задано, сайт сам берёт бесплатные модели `:free` из списка OpenRouter и обновляет выбор раз в час |
| `AI_DAILY_LIMIT_FREE`, `AI_DAILY_LIMIT_PAID` | Лимит сообщений ИИ в день без тарифа и с тарифом |
| `CLOUDPAYMENTS_PUBLIC_ID`, `CLOUDPAYMENTS_API_SECRET` | Ключи CloudPayments. Без них остаётся только оплата через Kaspi |
| `DATABASE_URL` | Строка подключения к Postgres (Supabase, пулер в режиме Transaction, порт 6543) |
| `TRUST_PROXY` | `1`, если сайт работает за Nginx или на хостинге с прокси |

## Подключение оплаты картой (CloudPayments)

1. Заключите договор с [CloudPayments Казахстан](https://cloudpayments.kz) и получите доступ к личному кабинету.
2. В кабинете откройте настройки сайта и скопируйте в `.env` **Public ID** (публичный ID терминала) и **API Secret**.
3. В разделе уведомлений включите и укажите адреса (вместо `example.kz` — ваш домен):
   - Check: `https://example.kz/api/payments/cloudpayments/check`
   - Pay: `https://example.kz/api/payments/cloudpayments/pay`
   - Fail: `https://example.kz/api/payments/cloudpayments/fail`
4. Сделайте тестовую оплату тестовой картой из документации CloudPayments и проверьте, что заказ стал «Оплачен».

Сервер проверяет подпись каждого уведомления (заголовок `Content-HMAC`), номер заказа, аккаунт ученика и сумму. Доступ открывается только после уведомления Pay от CloudPayments, а не по сигналу из браузера.

> Код сверен с документацией [developers.cloudpayments.ru](https://developers.cloudpayments.ru/) (виджет `widget.start`, коды ответов 0/10/11/12/13, подпись `Content-HMAC`), но с настоящим аккаунтом не проверялся. Перед запуском сделайте тестовую оплату.

**Kaspi Pay.** Чтобы принимать оплату через Kaspi автоматически, нужен договор с Kaspi как с продавцом. Пока его нет, работает перевод на Kaspi по номеру телефона с ручным подтверждением в кабинете преподавателя.

## Размещение в интернете

**Vercel + Supabase (основной вариант).** Проект Vercel подключён к этому репозиторию: каждый push в `main` автоматически выкладывает сайт. Страница отдаётся из `public/`, а сервер работает как функция `api/index.js` (см. `vercel.json`). Переменные из таблицы выше задаются в Vercel: Project → Settings → Environment Variables. После изменения переменных сделайте Redeploy.

**Другой хостинг.** Подойдёт любой с Node.js: VPS (ps.kz, Hoster.kz и др.), Render, Railway.

С Docker:

```bash
docker build -t shezhire .
```

```bash
docker run -d -p 3000:3000 --env-file .env shezhire
```

Без Docker: `npm ci --omit=dev`, затем `npm start` под менеджером процессов (pm2 или systemd), а перед ним Nginx с HTTPS (Let's Encrypt).

Обязательно HTTPS: без него браузер и CloudPayments не будут нормально работать с оплатой. На Vercel он включён сам.

Резервные копии базы делает Supabase (на бесплатном тарифе — ежедневно, хранятся недолго; см. Database → Backups).

## Как устроено

```
server.js            запуск на своём компьютере или VPS
api/index.js         точка входа на Vercel
vercel.json          настройки Vercel
server/app.js        все адреса API
server/course.js     модули, вопросы, тарифы — правьте здесь содержание курса
server/payments.js   CloudPayments и подтверждение оплат
server/ai.js         ИИ-репетитор (Claude API или OpenRouter, ответ потоком)
server/auth.js       регистрация, вход, сессии
server/db.js         подключение к Postgres
supabase/migrations/ таблицы базы (SQL)
public/              страница сайта: index.html, styles.css, app.js
test/                автотесты API
```

Верные ответы на вопросы хранятся только на сервере: браузер получает правильный ответ и объяснение лишь после того, как ученик выбрал вариант. Баллы за попытку сервер пересчитывает сам.

Чтобы добавить вопросы, допишите их в `server/course.js` в формате `['Вопрос', ['A', 'B', 'C', 'D'], индекс верного (с нуля), 'Объяснение']`.

Таблицы базы закрыты Row Level Security без политик: публичный REST API Supabase их не отдаёт, а сервер подключается к Postgres напрямую.
