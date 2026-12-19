'use strict';
// Подключение к Postgres (Supabase). Строка подключения — в DATABASE_URL.
// На Vercel используйте пулер Supabase в режиме transaction (порт 6543).
const pg = require('pg');

// bigint (id и время в миллисекундах) приходит из pg строкой — превращаем в число.
pg.types.setTypeParser(20, Number);

function open(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) throw new Error('Не задана переменная DATABASE_URL');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(connectionString) || connectionString.includes('host=/');
  const pool = new pg.Pool({
    connectionString,
    max: Number(process.env.DB_POOL_MAX) || 3,
    idleTimeoutMillis: 10_000,
    ssl: local ? false : { rejectUnauthorized: false },
  });
  pool.on('error', (e) => console.error('Postgres pool error:', e.message));

  const db = {
    pool,
    async all(sql, params = []) { return (await pool.query(sql, params)).rows; },
    async get(sql, params = []) { return (await pool.query(sql, params)).rows[0]; },
    async run(sql, params = []) { return pool.query(sql, params); },
    // Выполняет fn(client) в транзакции.
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const r = await fn(client);
        await client.query('COMMIT');
        return r;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
  };
  return db;
}

module.exports = { open };
