'use strict';
// Точка входа для Vercel: все запросы /api/* попадают сюда (см. vercel.json).
const { open } = require('../server/db');
const { createApp } = require('../server/app');

const app = createApp(open());
app.set('trust proxy', 1);
module.exports = app;
