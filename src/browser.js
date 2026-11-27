// Один persistent-браузер на весь срок жизни сервера.
// Профиль (куки, localStorage) лежит в DATA_DIR/browser-profile — на persistent диске Render,
// поэтому после перезапуска сервера залогиненными остаёмся.

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const cfg = require('./config');

let ctxPromise = null;

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function getBrowser() {
  if (ctxPromise) {
    try {
      const ctx = await ctxPromise;
      if (!ctx.isClosed()) return ctx;
    } catch {}
    ctxPromise = null;
  }
  ctxPromise = (async () => {
    const profile = path.join(cfg.DATA_DIR, 'browser-profile');
    fs.mkdirSync(profile, { recursive: true });
    const ctx = await chromium.launchPersistentContext(profile, {
      headless: true,
      viewport: { width: 1440, height: 900 },
      userAgent: USER_AGENT,
      acceptDownloads: true,
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
        '--lang=ru-RU',
      ],
    });
    console.log('[browser] запущен, профиль:', profile);
    return ctx;
  })();
  try {
    return await ctxPromise;
  } catch (e) {
    ctxPromise = null;
    throw e;
  }
}

async function closeBrowser() {
  if (!ctxPromise) return;
  try {
    const ctx = await ctxPromise;
    await ctx.close(); // сохраняет профиль
  } catch {}
  ctxPromise = null;
}

module.exports = { getBrowser, closeBrowser, USER_AGENT };
