'use strict';
try { process.loadEnvFile(); } catch { /* .env не обязателен */ }
const { open } = require('./server/db');
const { createApp } = require('./server/app');

const app = createApp(open());
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY);
const port = Number(process.env.PORT) || 3000;
app.listen(port, () => console.log(`Шежіре: http://localhost:${port}`));
