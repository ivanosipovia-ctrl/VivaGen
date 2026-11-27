// Решение капч через peak.fo — https://api.peak.fo/solve
// Поддерживаемые типы: turnstiletaskproxyless (без прокси), turnstiletask (через прокси),
// cloudflare5stask (5-секундный вызов Cloudflare, нужен прокси из env PROXY).

const cfg = require('./config');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function peakSolve(task, timeoutMs = 150000) {
  const res = await fetch(`${cfg.PEAK_API_URL}/solve`, {
    method: 'POST',
    headers: { 'X-API-Key': cfg.PEAK_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(task),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => ({}));
  if (!body.success) {
    const err = new Error(body.error || `peak: HTTP ${res.status}`);
    err.code = body.error_code || 'unknown';
    throw err;
  }
  return body;
}

async function peakBalance() {
  try {
    const res = await fetch(`${cfg.PEAK_API_URL}/balance`, {
      headers: { 'X-API-Key': cfg.PEAK_API_KEY },
      signal: AbortSignal.timeout(15000),
    });
    return await res.json();
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// Ищем sitekey виджета Turnstile на странице.
async function findTurnstileSitekey(page) {
  return await page.evaluate(() => {
    for (const el of document.querySelectorAll('[data-sitekey]')) {
      const sk = el.getAttribute('data-sitekey');
      if (sk) return sk;
    }
    for (const f of document.querySelectorAll('iframe')) {
      const src = f.src || '';
      let m = src.match(/render-sitekey\/([^/?#]+)/);
      if (m) return decodeURIComponent(m[1]);
      m = src.match(/[?&]sitekey=([^&]+)/);
      if (m) return decodeURIComponent(m[1]);
    }
    return null;
  });
}

async function hasTurnstile(page) {
  return await page.evaluate(() => {
    if (document.querySelector('.cf-turnstile, [data-sitekey]')) return true;
    for (const f of document.querySelectorAll('iframe')) {
      const src = f.src || '';
      if (src.includes('challenges.cloudflare.com')) return true;
    }
    return !!document.querySelector('textarea[name="cf-turnstile-response"]');
  });
}

// Решаем turnstile и подставляем токен в форму.
async function solveTurnstile(page) {
  const sitekey = await findTurnstileSitekey(page);
  if (!sitekey) {
    console.log('[captcha] turnstile виден, но sitekey не найден');
    return false;
  }
  console.log('[captcha] решаем turnstile, sitekey:', sitekey.slice(0, 16) + '…');
  const payload = {
    task_type: cfg.PROXY ? 'turnstiletask' : 'turnstiletaskproxyless',
    url: page.url(),
    sitekey,
  };
  if (cfg.PROXY) payload.proxy = cfg.PROXY;
  const body = await peakSolve(payload);
  const token = body.data.token;
  await page.evaluate((tok) => {
    const nodes = document.querySelectorAll(
      'textarea[name="cf-turnstile-response"], input[name="cf-turnstile-response"]'
    );
    nodes.forEach(n => {
      n.value = tok;
      n.dispatchEvent(new Event('input', { bubbles: true }));
      n.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }, token);
  await sleep(800);
  return true;
}

function isCfChallengePage(page) {
  const url = page.url();
  return url.includes('/cdn-cgi/') || url.includes('__cf_chl_');
}

// 5-секундный вызов Cloudflare: решаем через peak (нужен прокси) и подкладываем куки.
async function solveCf5(page) {
  if (!cfg.PROXY) {
    console.log('[captcha] cloudflare 5s обнаружен, прокси не задан — пробую перезагрузку');
    await sleep(8000);
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    return false;
  }
  const html = await page.content();
  const body = await peakSolve({
    task_type: 'cloudflare5stask',
    url: page.url(),
    proxy: cfg.PROXY,
    user_agent: await page.evaluate(() => navigator.userAgent),
    html,
  });
  const cookies = body.data.cookies || {};
  const list = Object.entries(cookies).map(([name, value]) => ({
    name, value, domain: new URL(page.url()).hostname, path: '/',
  }));
  await page.context().addCookies(list);
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await sleep(2000);
  return true;
}

// Главная точка входа: вызывать после каждой загрузки страницы.
async function handleChallenges(page) {
  try {
    if (isCfChallengePage(page) || (await page.title().catch(() => '')).toLowerCase().includes('just a moment')) {
      await solveCf5(page);
    }
    if (await hasTurnstile(page)) {
      await solveTurnstile(page);
    }
  } catch (e) {
    console.error('[captcha] ошибка:', e.message);
  }
}

module.exports = { handleChallenges, solveTurnstile, solveCf5, peakBalance, peakSolve };
