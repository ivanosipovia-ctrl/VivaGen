const express = require('express');
const path = require('path');
const fs = require('fs');

const cfg = require('./config');
const store = require('./store');
const routes = require('./routes');
const vivago = require('./vivago');
const { closeBrowser } = require('./browser');

store.setMeta('startedAt', Date.now());

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use(routes);
app.use(express.static(path.join(__dirname, '..', 'public')));

app.use((err, req, res, next) => {
  console.error('[server]', err);
  res.status(500).json({ error: 'внутренняя ошибка' });
});

const server = app.listen(cfg.PORT, () => {
  console.log(`[server] слушаю http://0.0.0.0:${cfg.PORT}`);
  console.log(`[server] data dir: ${cfg.DATA_DIR}`);
});

// ---- стартовый логин: один раз, дальше сессия живёт в профиле ----
(async () => {
  try {
    await vivago.ensureSession(false);
    console.log('[server] аккаунт vivago готов');
  } catch (e) {
    console.error('[server] стартовый логин не удался:', e.message, '— повторю через минуту');
    const retry = setInterval(async () => {
      try {
        await vivago.ensureSession(true);
        console.log('[server] логин восстановлен');
        clearInterval(retry);
      } catch (err) {
        console.error('[server] повтор не удался:', err.message);
      }
    }, 60000);
  }
})();

// ---- поддержание сессии: каждые 10 минут проверяем, не разлогинило ли ----
const keepAliveTimer = setInterval(() => vivago.keepAlive(), 10 * 60 * 1000);

// ---- graceful shutdown (Render перезапускает сервис) ----
async function shutdown(signal) {
  console.log(`[server] ${signal} — сохраняю браузер и выхожу`);
  clearInterval(keepAliveTimer);
  try { store.saveNow(); } catch {}
  try { await closeBrowser(); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => console.error('[server] unhandled:', e));
