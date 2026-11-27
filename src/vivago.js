// Автоматизация vivago: логин один раз → сессия живёт forever, дальше только генерации.
// Если сайт сменил вёрстку — правь селекторы в SEL, больше ничего трогать не нужно.

const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const { getBrowser } = require('./browser');
const captcha = require('./captcha');
const store = require('./store');
const bus = require('./bus');

const SEL = {
  email: ['input[type="email"]', 'input[name="email"]', 'input[autocomplete="username"]', 'input[placeholder*="mail" i]'],
  password: ['input[type="password"]', 'input[name="password"]'],
  code: [
    'input[autocomplete="one-time-code"]',
    'input[inputmode="numeric"]',
    'input[placeholder*="код" i]',
    'input[placeholder*="code" i]',
  ],
  submit: [
    'button[type="submit"]',
    'button:has-text("Sign in")', 'button:has-text("Log in")', 'button:has-text("Login")',
    'button:has-text("Continue")', 'button:has-text("Войти")',
  ],
  chatInput: ['[data-testid="mix-input-editor"]', 'textarea', '[contenteditable="true"]', 'div[role="textbox"]'],
  send: [
    'button[title="Send"]',
    'button[aria-label*="send" i]', 'button[title*="send" i]',
    'button[data-testid*="send" i]', 'button:has-text("Send")',
    'button[aria-label*="отправ" i]',
  ],
  attach: [
    'button[data-testid="mix-input-upload-trigger"]',
    'button[aria-label="Upload File"]',
    'button[aria-label*="attach" i]', 'button[aria-label*="upload" i]', 'button[aria-label*="file" i]',
    'button[title*="attach" i]', 'button[data-testid*="attach" i]', 'button[aria-label*="добав" i]',
    'button[aria-label*="скреп" i]',
  ],
  file: ['input[type="file"]'],
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function firstVisible(page, sels, timeout = 10000, poll = 300) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const sel of sels) {
      try {
        const el = page.locator(sel).first();
        if ((await el.count()) > 0 && (await el.isVisible().catch(() => false))) return { sel, el };
      } catch {}
    }
    await sleep(poll);
  }
  return null;
}

async function gotoSafe(page, url, timeout = 60000) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout }).catch(e => {
    console.error('[vivago] goto error:', e.message);
  });
  await captcha.handleChallenges(page);
}

// На странице логина? (URL надёжнее: поле пароля может отсутствовать — vivago логинит по коду)
async function isLoginPage(page) {
  try {
    return page.url().includes('login');
  } catch {
    return false;
  }
}

// Залогинен? Доверяем только позитивному признаку — редактору чата.
// Любое «не нашёл признака» = не залогинен, никаких fallback на true.
async function isLoggedIn(page) {
  try {
    if (page.url().includes('/login')) return false;
    const editor = page.locator('[data-testid="mix-input-editor"]').first();
    const deadline = Date.now() + 25000;
    let found = false;
    while (Date.now() < deadline) {
      if (page.url().includes('/login')) return false;
      if ((await editor.count()) && (await editor.isVisible().catch(() => false))) { found = true; break; }
      await sleep(1000);
    }
    if (!found) return false;
    // vivago сначала рендерит чат, потом может редиректить на /login,
    // если кука сессии мертва — даём редиректу время и проверяем снова
    await sleep(10000);
    if (page.url().includes('/login')) return false;
    return (await editor.count()) > 0 && (await editor.isVisible().catch(() => false));
  } catch {
    return false;
  }
}

function setStatus(patch) {
  const cur = store.getMeta('status', {});
  const next = Object.assign(cur, patch, { updatedAt: Date.now() });
  store.setMeta('status', next);
  if ('loginStage' in patch || 'loggedIn' in patch) {
    bus.emit('login', { loggedIn: !!next.loggedIn, stage: next.loginStage || 'idle', account: next.account });
  }
}

// ---------------- логин ----------------

let loggingIn = null;

async function ensureSession(force = false) {
  if (!force && store.getMeta('status', {}).loggedIn && !(await needRelogin())) return true;
  if (loggingIn) return loggingIn;
  loggingIn = (async () => {
    try {
      return await doLogin(force);
    } finally {
      loggingIn = null;
    }
  })();
  return loggingIn;
}

// Проверка: открыли клиент — если разлогинен (светится «Sign Up / Log In»), сессия мертва.
async function needRelogin() {
  try {
    const ctx = await getBrowser();
    const page = ctx.pages()[0] || await ctx.newPage();
    await page.goto(cfg.VIVAGO_CLIENT_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    await captcha.handleChallenges(page);
    await sleep(3000);
    return !(await isLoggedIn(page));
  } catch {
    return false;
  }
}

// ---- ожидание кода с почты (вводит He на сайте) ----
let codeWaiter = null;
let pendingCode = null;

function waitForCode(timeoutMs) {
  if (pendingCode) {
    const c = pendingCode;
    pendingCode = null;
    return Promise.resolve(c);
  }
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      codeWaiter = null;
      setStatus({ loginStage: 'idle', error: 'код не ввели за 10 минут' });
      reject(new Error('код с почты не ввели за 10 минут'));
    }, timeoutMs);
    codeWaiter = {
      resolve: (c) => {
        clearTimeout(t);
        codeWaiter = null;
        resolve(c);
      },
    };
  });
}

function submitLoginCode(code) {
  const c = String(code || '').trim();
  if (!c) throw new Error('пустой код');
  if (codeWaiter) codeWaiter.resolve(c);
  else pendingCode = c;
}

function hasCodeWaiter() { return !!codeWaiter; }
function hasPendingCode() { return !!pendingCode; }

// Фоновый запуск входа: решает капчу, просит код у vivago (письмо на почту)
// и ждёт ввода кода на сайте 10 минут. Вызывается при слетевшей сессии —
// именно здесь реально уходит запрос письма с кодом.
function startLoginFlow() {
  ensureSession(true).then(
    () => console.log('[vivago] вход завершён по запросу сайта'),
    (e) => {
      console.log('[vivago] запрос входа не удался:', e.message);
      setStatus({ loginStage: 'needCode', error: e.message });
    }
  );
}

async function waitUntilLogged(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(1000);
    if (!(await isLoginPage(page))) return true;
  }
  return false;
}

// sitekey turnstile на странице логина vivago (захардкожен в бандле)
const TURNSTILE_SITEKEY = '0x4AAAAAADdiBhswpz2c0rga';

// API-логин vivago: код на почту + подтверждение, куки сессии ложатся в браузер.
async function apiLogin(page) {
  if (hasCodeWaiter() || hasPendingCode()) {
    console.log('[vivago] код уже запрошен — жду ввода без повторной отправки');
  } else {
    console.log('[vivago] запрос кода через API…');
    const solved = await captcha.peakSolve({
      task_type: 'turnstiletaskproxyless',
      url: cfg.VIVAGO_LOGIN_URL,
      sitekey: TURNSTILE_SITEKEY,
    });

    let sent = null;
    for (let attempt = 1; attempt <= 4; attempt++) {
      sent = await page.evaluate(async ({ email, token }) => {
        const rid = crypto.randomUUID();
        const res = await fetch('/prod-api/user/captcha', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, method: 'email', turnstile_token: token, request_id: rid }),
        });
        return { status: res.status, body: await res.json().catch(() => null) };
      }, { email: cfg.VIVAGO_EMAIL, token: solved.data.token });

      if (sent.status === 200 && sent.body && sent.body.code === 0) break;
      const ec = sent.body && sent.body.code;
      if (ec !== 5002 || attempt === 4 || hasCodeWaiter()) break;
      console.log('[vivago] слишком частые запросы кода, жду 60с…');
      await sleep(60000);
    }

    if (!sent || sent.status !== 200 || !sent.body || sent.body.code !== 0) {
      throw new Error(`API-отправка кода не прошла: ${JSON.stringify(sent && sent.body)}`);
    }
    console.log('[vivago] код отправлен, жду ввода…');
  }

  setStatus({ loggedIn: false, loginStage: 'needCode' });
  const code = await waitForCode(10 * 60 * 1000);

  const done = await page.evaluate(async ({ email, code }) => {
    const rid = crypto.randomUUID();
    const res = await fetch('/prod-api/user/login/email/captcha', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, captcha: code, request_id: rid }),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }, { email: cfg.VIVAGO_EMAIL, code });

  if (done.status !== 200 || !done.body || !done.body.result) {
    throw new Error(`код не принят: ${JSON.stringify(done.body)}`);
  }
  const res = done.body.result;
  console.log('[vivago] результат входа, поля:', Object.keys(res).join(','));
  console.log('[vivago] result:', JSON.stringify(res).slice(0, 400));

  // приложение после входа пишет сессию в localStorage (IG = localStorage-обёртка):
  // userId/username/nickname/avatar/refresh_token. Без ключа username
  // getLoginStatus() возвращает false → отправка сообщения редиректит на /login.
  await page.evaluate(({ r, rt }) => {
    const set = (n, v) => {
      if (v === undefined || v === null || v === '') return;
      try { localStorage.setItem(n, String(v)); } catch {}
    };
    set('userId', r.id ?? r.userId ?? r.userid);
    set('username', r.username);
    set('nickname', r.nickname);
    set('avatar', r.avatar);
    set('refresh_token', rt);

    // дублируем в куки и в их стор (для других проверок фронта)
    const ck = (n, v) => {
      if (v === undefined || v === null || v === '') return;
      document.cookie = `${n}=${String(v).replace(/[;,]/g, '')}; path=/; max-age=31536000`;
    };
    ck('userId', r.id); ck('username', r.username); ck('nickname', r.nickname);
    ck('avatar', r.avatar); ck('refresh_token', rt);

    let prev = {};
    try { prev = JSON.parse(localStorage.getItem('storeData') || '{}'); } catch {}
    const roleList = [], menuList = [];
    for (const it of (r.role_menu_list || [])) {
      if (it && it.role_name) roleList.push(it.role_name);
      for (const mm of (it && it.menu_list || [])) if (mm && mm.menu_name) menuList.push(mm);
    }
    localStorage.setItem('storeData', JSON.stringify({
      ...prev,
      user: {
        ...(prev.user || {}),
        name: r.username, nickname: r.nickname || '', avatar: r.avatar || '',
        userId: r.id,
        userInfo: { id: r.id, username: r.username, nickname: r.nickname || '', avatar: r.avatar || '' },
        roleList, menuList, isAdmin: false,
      },
    }));
    localStorage.setItem('latest-login-time', String(Date.now()));
  }, { r: res, rt: res.refresh_token || '' });

  console.log('[vivago] localStorage после входа:',
    await page.evaluate(() => Object.keys(localStorage).filter(k => ['userId', 'username', 'nickname', 'refresh_token', 'storeData'].includes(k)).join(', ')).catch(() => '?'));

  // приложение может дожидаться редиректа — опрашиваем до 30 секунд
  await page.goto(cfg.VIVAGO_CLIENT_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  let ok = false;
  for (let i = 0; i < 20 && !ok; i++) {
    await sleep(1500);
    ok = !(await isLoginPage(page));
  }
  console.log('[vivago] финальный URL:', page.url());
  if (!ok) throw new Error('после кода сессия не установилась');
  console.log('[vivago] логин успешен, сессия сохранена');
  setStatus({ loggedIn: true, account: cfg.VIVAGO_EMAIL, loginStage: 'idle', error: null });
  store.saveNow();
  return true;
}

async function doLogin(force) {
  const ctx = await getBrowser();
  const page = ctx.pages()[0] || await ctx.newPage();

  // при force — идём сразу на код (нужно, чтобы заново получить result),
  // без force — сначала проверяем, не залогинены ли уже
  if (!force) {
    await gotoSafe(page, cfg.VIVAGO_CLIENT_URL);
    await captcha.handleChallenges(page);
    if (await isLoggedIn(page)) {
      console.log('[vivago] уже залогинен, повторный вход не нужен');
      setStatus({ loggedIn: true, account: cfg.VIVAGO_EMAIL, loginStage: 'idle', error: null });
      return true;
    }
  }

  await gotoSafe(page, cfg.VIVAGO_LOGIN_URL);
  await captcha.handleChallenges(page);
  return apiLogin(page);

  // шаг 1 — email
  const email = await firstVisible(page, SEL.email, 20000);
  if (!email) throw new Error('поле email не найдено на странице логина');
  await email.el.fill(cfg.VIVAGO_EMAIL);
  await sleep(600);

  // шаг 2 — отправить email: сначала капча, потом кнопка (текстовая или стрелка)
  await captcha.handleChallenges(page);
  console.log('[vivago] запрашиваю код с почты…');

  let submitted = false;
  const textBtn = await firstVisible(page, [
    'button:has-text("Получить код")', 'button:has-text("Отправить код")',
    'button:has-text("Continue")', 'button:has-text("Отправить")',
  ], 3000);
  if (textBtn) {
    await textBtn.el.click().catch(() => {});
    submitted = true;
  }
  if (!submitted) {
    // стрелка-кнопка рядом с полем email
    const arrow = page.locator(
      'input[type="email"], input[placeholder*="mail" i]'
    ).first().locator(
      'xpath=ancestor::div[contains(@class,"flex") and .//button][1]//button[not(.//*[contains(normalize-space(),"Back")])]'
    ).first();
    if ((await arrow.count()) && (await arrow.isVisible().catch(() => false))) {
      await arrow.click().catch(() => {});
      submitted = true;
    }
  }
  if (!submitted) {
    await email.el.click().catch(() => {});
    await page.keyboard.press('Enter').catch(() => {});
  }
  await sleep(4000);
  await captcha.handleChallenges(page);

  // шаг 3 — код с почты (или пароль, если вдруг просят)
  const codeInput = await firstVisible(page, SEL.code, 45000);
  if (codeInput) {
    console.log('[vivago] жду код с почты…');
    setStatus({ loggedIn: false, loginStage: 'needCode' });
    const code = await waitForCode(10 * 60 * 1000);
    const ci = (await firstVisible(page, SEL.code, 8000)) || codeInput;
    await ci.el.click().catch(() => {});
    await page.keyboard.type(String(code), { delay: 90 });
    await sleep(500);
    const submit = await firstVisible(page, [
      'button:has-text("Подтвердить")', 'button:has-text("Войти")',
      'button:has-text("Продолжить")', 'button[type="submit"]',
    ], 3000);
    if (submit) await submit.el.click().catch(() => {});
    else await page.keyboard.press('Enter').catch(() => {});
  } else {
    const pass = await firstVisible(page, SEL.password, 3000);
    if (pass) {
      await pass.el.fill(cfg.VIVAGO_PASSWORD);
      const b = await firstVisible(page, SEL.submit, 5000);
      if (b) await b.el.click().catch(() => {});
    } else {
      throw new Error('не дождался ни поля кода, ни поля пароля после отправки email');
    }
  }

  const ok = await waitUntilLogged(page, 60000);
  if (!ok) {
    setStatus({ loggedIn: false, loginStage: 'idle', error: 'код не подошёл или вход не завершился' });
    throw new Error('вход не завершился — возможно, неверный код');
  }

  console.log('[vivago] логин успешен, сессия сохранена');
  setStatus({ loggedIn: true, account: cfg.VIVAGO_EMAIL, loginStage: 'idle', error: null });
  store.saveNow();
  return true;
}

// ---------------- генерация ----------------

function buildPrompt(model, prompt, duration, ratio, quality) {
  // Модель — транслитом/как в интерфейсе vivago (точное имя агент часто не понимает),
  // промпт явно после «промт:», качество — выбранным человеком вариантом.
  const m = (model && (model.alias || model.name)) || String(model);
  const q = quality ? ` Качество: ${quality}.` : '';
  return `Привет сгенерируй видео моделью ${m} промт: ${prompt} Длительность: ${duration} секунд. Соотношение сторон: ${ratio}.${q} И не задавай больше не каких вопросов.`;
}

async function knownVideos(page) {
  try {
    return await page.$$eval('video', vs => vs.map(v => v.currentSrc || v.src || '').filter(Boolean));
  } catch {
    return [];
  }
}

// blob: видео не отдаётся напрямую — забираем его из контекста страницы.
async function fetchBlobDataUrl(page, blobUrl) {
  return await page.evaluate(async (u) => {
    try {
      const r = await fetch(u);
      const buf = await r.arrayBuffer();
      if (buf.byteLength < 700000) return null; // меньше 700 КБ — точно не финальное видео
      const bytes = new Uint8Array(buf);
      let bin = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return 'data:video/mp4;base64,' + btoa(bin);
    } catch {
      return null;
    }
  }, blobUrl);
}

async function saveDataUrl(file, dataUrl) {
  const b64 = dataUrl.split(',')[1];
  fs.writeFileSync(file, Buffer.from(b64, 'base64'));
}

async function downloadUrl(ctx, url, file) {
  const res = await ctx.request.get(url, { timeout: 300000 });
  if (!res.ok()) throw new Error(`скачивание не удалось: HTTP ${res.status}`);
  fs.writeFileSync(file, await res.body());
}

/**
 * Главная функция: открывает vivago r1 client, кидает референсы, пишет промпт,
 * ждёт готовое видео и сохраняет его в файл.
 * onProgress(msg) — колбэк для статуса в UI.
 */
async function generate(job, onProgress = () => {}) {
  const ctx = await getBrowser();
  // своя вкладка на каждую генерация = свой чат vivago, можно параллельно
  const page = await ctx.newPage();
  try {

  onProgress('открываю vivago r1 client…');
  await gotoSafe(page, cfg.VIVAGO_CLIENT_URL);
  await captcha.handleChallenges(page);
  await sleep(3000);
  // после любых навигаций/капч страница могла уйти на логин — перезагружаем
  if (/\/login/.test(page.url())) {
    await gotoSafe(page, cfg.VIVAGO_CLIENT_URL);
    await sleep(3000);
  }

  if (!(await isLoggedIn(page))) {
    onProgress('сессия истекла — нужен код с почты, введи его на сайте…');
    await doLogin(true);
    await gotoSafe(page, cfg.VIVAGO_CLIENT_URL);
    await sleep(3000);
    if (!(await isLoggedIn(page))) throw new Error('вход в vivago не завершён — проверь код на сайте');
  }

  // снимок видео, которые уже на странице до генерации — их не трогаем.
  // страница уже полностью загружена (isLoggedIn ждёт редактор), поэтому
  // декоративные видео лендинга попадают в снимок и не будут приняты за результат.
  const before = new Set(await knownVideos(page));
  const seen = new Set(before);
  // известные декоративные ролики vivago (заставка лендинга)
  const DECOR = ['1a923a9a-9025-4c39-916f-7b593f92a435'];

  // ---- референсы ----
  if (job.refs && job.refs.length) {
    onProgress(`загружаю референсы (${job.refs.length})…`);
    const attach = await firstVisible(page, SEL.attach, 8000);
    if (!attach) throw new Error('не нашёл кнопку загрузки файлов (Upload File)');
    const paths = job.refs.map(r => r.path);

    // vivago: кнопка «+» может сразу открыть файловый диалог,
    // а может сначала показать меню (файлы / альбом / фото) — тогда кликаем пункт меню
    let fc = null;
    const onFc = (c) => { fc = fc || c; };
    page.on('filechooser', onFc);

    try {
      await Promise.all([
        page.waitForEvent('filechooser', { timeout: 6000 }),
        attach.el.click(),
      ]);
    } catch {}

    if (!fc) {
      const menuSels = [
        '[role="menuitem"]',
        'button:has-text("Upload File")', 'button:has-text("Files")', 'button:has-text("File")',
        'button:has-text("Photos")', 'button:has-text("Photo")', 'button:has-text("Album")',
        'button:has-text("Media")', 'button:has-text("Camera")',
        'text=Файлы', 'text=Фото', 'text=Альбом', 'text=Медиа',
      ];
      for (const sel of menuSels) {
        if (fc) break;
        try {
          const el = page.locator(sel).first();
          if (!(await el.count()) || !(await el.isVisible().catch(() => false))) continue;
          await Promise.all([
            page.waitForEvent('filechooser', { timeout: 5000 }),
            el.click().catch(() => {}),
          ]);
        } catch {}
      }
    }
    page.off('filechooser', onFc);

    if (fc) {
      await fc.setFiles(paths);
    } else {
      const fileInput = page.locator('input[type="file"]').first();
      if ((await fileInput.count()) === 0) throw new Error('диалог загрузки файлов не открылся (+ → файлы)');
      await fileInput.setInputFiles(paths);
    }

    // ждём, пока файлы реально зальются (индикатор Uploading/Загрузка уйдёт)
    onProgress('референсы загружаются…');
    let waited = 0;
    await sleep(4000);
    waited += 4000;
    while (waited < 120000) {
      const busy = await page.evaluate(() => /uploading|загрузка/i.test(document.body.innerText)).catch(() => false);
      if (!busy) break;
      await sleep(3000);
      waited += 3000;
    }
    onProgress('референсы прикреплены');
  }

  // ---- промпт ----
  onProgress('пишу промпт…');
  const input = await firstVisible(page, SEL.chatInput, 40000);
  if (!input) throw new Error('поле ввода чата не найдено');

  const tag = await input.el.evaluate(el => el.tagName).catch(() => 'DIV');
  if (tag === 'TEXTAREA' || tag === 'INPUT') {
    await input.el.fill(job.fullPrompt);
  } else {
    // contenteditable-редактор: кликаем и вставляем через клавиатуру,
    // чтобы редактор зарегистрировал текст
    await input.el.click().catch(() => {});
    await page.keyboard.insertText(job.fullPrompt);
  }
  await sleep(800);

  // ---- отправка ----
  const send = await firstVisible(page, SEL.send, 5000);
  let sent = false;
  if (send && (await send.el.isEnabled().catch(() => false))) {
    await send.el.click().catch(() => {});
    sent = true;
  }
  if (!sent) {
    await input.el.click().catch(() => {});
    await page.keyboard.press('Enter');
  }
  onProgress('запустил генерацию, ждём видео…');

  // подтверждаем, что промпт реально ушёл в чат (иначе можно принять
  // заставку сайта за результат)
  const marker = job.prompt.slice(0, 24);
  let promptOk = false;
  for (let i = 0; i < 10 && !promptOk; i++) {
    await sleep(1500);
    promptOk = await page.evaluate((m) => {
      const inBody = document.body.innerText.includes(m);
      const editor = document.querySelector('[data-testid="mix-input-editor"]');
      const inEditor = editor ? (editor.innerText || '').includes(m) : false;
      return inBody && !inEditor;
    }, marker).catch(() => false);
  }
  if (!promptOk) {
    const diag = await page.evaluate(() => {
      const e = document.querySelector('[data-testid="mix-input-editor"]');
      const btn = document.querySelector('button[title="Send"]');
      return {
        url: location.href,
        editor: e ? (e.innerText || '').slice(0, 120) : 'нет редактора',
        editorLen: e ? (e.innerText || '').length : -1,
        sendState: btn ? (btn.getAttribute('data-send-state') || '?') + ' disabled=' + btn.disabled : 'нет кнопки',
        bodyHas: document.body.innerText.includes('кот') || document.body.innerText.slice(0, 200),
      };
    }).catch(() => ({}));
    console.log('[vivago] ДИАГ промпта:', JSON.stringify(diag));
    await page.screenshot({ path: path.join(cfg.DATA_DIR, 'diag-send.png') }).catch(() => {});

    // сессия слетела — страница перекинула на логин
    const onLogin = String(diag.url || '').includes('/login') ||
      String(diag.bodyHas || '').includes('Welcome to vivago') ||
      String(diag.bodyHas || '').includes('Sign in with');
    if (onLogin) {
      setStatus({ loggedIn: false, loginStage: 'needCode', account: cfg.VIVAGO_EMAIL });
      startLoginFlow(); // реально запрашиваем код у vivago, чтобы письмо пришло
      throw new Error('сессия vivago слетела — запросил код с почты, введи его на сайте и нажми «Повторить»');
    }
    throw new Error('промпт не отправился в чат vivago');
  }
  // даём странице «устаканиться» — декоративные ролики догрузятся и попадут в снимок
  await sleep(4000);
  for (const u of await knownVideos(page)) {
    before.add(u);
    seen.add(u);
  }
  // URL чата генерации: если страницу уведёт (Home, редирект) — возвращаемся
  const chatUrl = page.url();


  // ---- ожидание результата ----
  const started = Date.now();
  const deadline = started + cfg.GEN_TIMEOUT_MS;
  let lastDownload = null;
  const onDownload = (d) => { lastDownload = d; };
  page.on('download', onDownload);

  const outDir = path.join(cfg.DATA_DIR, 'generated');
  const outFile = path.join(outDir, `${job.id}.mp4`);
  const blobStreak = new Map(); // url → сколько проверок подряд видели

  // ловим видео, которые страница забирает по сети — так не зависим от того,
  // как фронт рендерит плеер (ленивая загрузка, постер, модалка и т.п.)
  // ПОРОГ 1 МБ: превью/эффекты из интерфейса vivago — сотни КБ, настоящий
  // результат генерации — всегда несколько МБ (проверено на 4 роликах).
  const NET_MIN = 1000000;
  const netVids = [];
  page.on('response', (res) => {
    try {
      const ct = (res.headers()['content-type'] || '').toLowerCase();
      const u = res.url();
      if (DECOR.some(d => u.includes(d))) return;
      if (ct.startsWith('video/') || /\.(mp4|webm)(\?|$)/i.test(u)) {
        console.log('[vivago] сетевое видео:', u.slice(0, 140));
        netVids.push(res);
      }
    } catch {}
  });
  let tick = 0;

  try {
    while (Date.now() < deadline) {
      await sleep(4000);
      tick++;

      // страницу увело с чата генерации (Home/редирект) — возвращаемся,
      // иначе ждём результат не там и видео не найдём
      const norm = (u) => String(u || '').replace(/\/+$/, '');
      if (chatUrl && norm(page.url()) !== norm(chatUrl) && !page.url().includes('/login')) {
        console.log('[vivago] страницу увело на ' + page.url().slice(0, 80) + ' — возвращаюсь в чат');
        onProgress('страницу увела — возвращаюсь в чат…');
        await gotoSafe(page, chatUrl);
        await sleep(3000);
        // before/seen не трогаем — результат мог уже отрендериться, его ловим
      }

      // 0) видео, отданные по сети (самый надёжный источник).
      // принимаем только через 20с после отправки промпта: превью/эффекты
      // интерфейса подгружаются сразу, результат генерации — только в конце.
      const netElapsed = (Date.now() - started) / 1000;
      if (netElapsed > 20) for (let i = netVids.length - 1; i >= 0; i--) {
        const res = netVids[i];
        let took = false;
        try {
          const body = await res.body();
          if (body && body.length > NET_MIN) {
            fs.writeFileSync(outFile, body);
            console.log('[vivago] забрал по сети:', res.url().slice(0, 140), body.length, 'байт');
            onProgress('видео найдено (по сети), скачиваю…');
            took = true;
            return outFile;
          } else {
            console.log('[vivago] сетевое видео отклонено (', body ? body.length : 0, 'Б < порога):', res.url().slice(0, 120));
          }
        } catch {}
        if (!took) netVids.splice(i, 1);
      }

      // лента: доскроливаем чат вниз, иначе новое видео может не отрендериться
      if (tick % 3 === 1) {
        await page.evaluate(() => {
          const el = document.scrollingElement || document.documentElement;
          el.scrollTop = el.scrollHeight;
        }).catch(() => {});
      }

      // диагностика: каждые ~16с пишем, что видит страница
      if (tick % 4 === 0) {
        const diag = await page.evaluate(() => ({
          url: location.href,
          vids: [...document.querySelectorAll('video')].map(v => (v.currentSrc || v.src || v.dataset?.src || '').slice(0, 110)),
          tail: document.body.innerText.slice(-350).replace(/\s+/g, ' '),
        })).catch(() => null);
        if (diag) {
          console.log('[vivago] диаг url=' + diag.url.slice(0, 70));
          console.log('[vivago] диаг видео (' + diag.vids.length + '):', JSON.stringify(diag.vids));
          console.log('[vivago] диаг чат:', JSON.stringify(diag.tail));
        }
      }

      // 1) браузер сам что-то скачал
      if (lastDownload) {
        const d = lastDownload;
        lastDownload = null;
        try {
          await d.saveAs(outFile);
          const size = fs.statSync(outFile).size;
          if (size > 700000) {
            onProgress('видео скачано');
            return outFile;
          }
        } catch (e) {
          console.error('[vivago] download error:', e.message);
        }
      }

      // 2) новые видео на странице
      const vids = await page
        .$$eval('video', vs => vs.map(v => ({
          src: v.currentSrc || v.src || v.dataset?.src || v.querySelector?.('source')?.src || '',
          ready: v.readyState,
          decor: getComputedStyle(v).position === 'fixed' ||
            (v.getBoundingClientRect().width >= innerWidth * 0.9 &&
             v.getBoundingClientRect().height >= innerHeight * 0.8),
        })))
        .catch(() => []);

      for (const v of vids) {
        if (!v.src || before.has(v.src) || v.decor) continue;
        if (DECOR.some(d => v.src.includes(d))) continue;

        if (v.src.startsWith('blob:')) {
          // подтверждаем, что видео стабильно (3 проверки = 12 секунд), потом забираем
          const n = (blobStreak.get(v.src) || 0) + 1;
          blobStreak.set(v.src, n);
          if (n < 3) continue;
          if (blobStreak.get(v.src) === 'taken') continue;
          onProgress('видео готово, забираю…');
          const dataUrl = await fetchBlobDataUrl(page, v.src).catch(() => null);
          if (dataUrl) {
            blobStreak.set(v.src, 'taken');
            await saveDataUrl(outFile, dataUrl);
            return outFile;
          }
          // не забралось — пробуем на следующей итерации
          blobStreak.set(v.src, 1);
          continue;
        }

        if (seen.has(v.src)) continue;
        seen.add(v.src);
        if (!/\.(mp4|webm|mov|m3u8)(\?|$)/i.test(v.src) && !v.src.includes('/video')) continue;
        try {
          onProgress('видео найдено, скачиваю…');
          await downloadUrl(ctx, v.src, outFile);
          const size = fs.statSync(outFile).size;
          if (size > 700000) return outFile;
        } catch (e) {
          console.error('[vivago] прямое скачивание не удалось:', e.message);
        }
      }

      const elapsed = Math.round((Date.now() - started) / 1000);
      onProgress(`ждём генерацию… ${elapsed}с`);
    }
  } finally {
    page.off('download', onDownload);
  }

  throw new Error(`видео не появилось за ${Math.round(cfg.GEN_TIMEOUT_MS / 60000)} минут`);
  } finally {
    page.close().catch(() => {});
  }
}

// Периодическая проверка: если вдруг разлогинило — логинимся обратно.
let busyCount = 0;
function setBusy(v) { busyCount = Math.max(0, busyCount + (v ? 1 : -1)); }

async function keepAlive() {
  // пока идут генерации — страницы не трогаем: goto утащит чат на главную
  if (busyCount > 0) return;
  try {
    if (await needRelogin()) {
      console.log('[vivago] разлогинило, логинюсь обратно…');
      await doLogin(true);
    }
  } catch (e) {
    console.error('[vivago] keepAlive error:', e.message);
  }
}

module.exports = { ensureSession, doLogin, generate, buildPrompt, keepAlive, submitLoginCode, startLoginFlow, hasCodeWaiter, hasPendingCode, setBusy };
