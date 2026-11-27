// ---------- состояние ----------
const state = {
  token: localStorage.getItem('adminToken') || '',
  models: [],
  ratios: [],
  maxRefs: 8,
  selected: null,
  refs: [],
  activeJob: null,
  jobs: [],
};

function fmtDur(sec) {
  if (sec == null) return '';
  sec = Math.round(sec);
  if (sec < 60) return `${sec}с`;
  const m = Math.floor(sec / 60), s = sec % 60;
  return s ? `${m}м ${s}с` : `${m}м`;
}

const $ = (id) => document.getElementById(id);

// ---------- утилиты ----------
function headers(json = false) {
  const h = {};
  if (state.token) h['X-Admin-Token'] = state.token;
  if (json) h['Content-Type'] = 'application/json';
  return h;
}

async function api(url, opts = {}) {
  const res = await fetch(url, Object.assign({ headers: headers(opts.json) }, opts));
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

let toastTimer = null;
function toast(msg, isErr = false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (isErr ? ' err' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 4000);
}

const fmtTime = (ts) => new Date(ts).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

// ---------- вкладки ----------
document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    btn.classList.add('active');
    $('view-' + btn.dataset.view).classList.add('active');
    if (btn.dataset.view === 'history') loadHistory();
    if (btn.dataset.view === 'keys') loadKeys();
  });
});

// ---------- модели ----------
async function loadModels() {
  try {
    const data = await api('/api/models');
    state.models = data.models;
    state.ratios = data.ratios;
    state.maxRefs = data.maxRefs;
    renderModels();
    renderRatios();
    selectModel(state.models[0].id);
    if (data.authRequired && !state.token) openSettings();
  } catch (e) {
    toast('не удалось загрузить модели: ' + e.message, true);
  }
}

function renderModels() {
  $('modelGrid').innerHTML = state.models.map(m => {
    const badges = [];
    badges.push(m.fixed
      ? `<span class="badge fixed">${m.fixedDuration}с фикс</span>`
      : `<span class="badge dur">${(m.durations || []).join('/')}с</span>`);
    badges.push(`<span class="badge refv">${refLabel(m.refs)}</span>`);
    return `<div class="model-card" data-id="${m.id}">
      <div class="model-name">${m.name}</div>
      <div class="model-badges">${badges.join('')}</div>
    </div>`;
  }).join('');
  document.querySelectorAll('.model-card').forEach(card => {
    card.addEventListener('click', () => selectModel(card.dataset.id));
  });
}

function renderRatios() {
  $('ratioSel').innerHTML = state.ratios.map(r => `<option value="${r}">${r}</option>`).join('');
  $('ratioSel').value = '16:9';
}

function selectModel(id) {
  const m = state.models.find(x => x.id === id);
  if (!m) return;
  state.selected = m;
  document.querySelectorAll('.model-card').forEach(c =>
    c.classList.toggle('selected', c.dataset.id === id));

  $('durationSel').innerHTML = m.durations.map(d => `<option value="${d}">${d} сек</option>`).join('');
  $('durationSel').disabled = m.fixed;

  const quals = m.qualities || ['1080p'];
  $('qualitySel').innerHTML = quals.map(q => `<option value="${q}">${q}</option>`).join('');
  $('qualitySel').value = quals.includes('1080p') ? '1080p' : quals[0];

  $('limitsInfo').textContent = `длительность: ${m.durations.join(', ')}с · референсы: ${refLabel(m.refs)}`;

  const accept = [];
  if (m.refs.includes('photo')) accept.push('image/*');
  if (m.refs.includes('video')) accept.push('video/*');
  if (m.refs.includes('audio')) accept.push('audio/*');
  $('refsInput').accept = accept.join(',');
  $('refsHint').textContent = `до ${state.maxRefs} файлов · ${refLabel(m.refs)}`;
  $('dropHint').textContent = dropLabel(m.refs);
  validateRefs();
}

function refLabel(refs) {
  const parts = [];
  if (refs.includes('photo')) parts.push('фото');
  if (refs.includes('video')) parts.push('видео');
  if (refs.includes('audio')) parts.push('аудио');
  return parts.join(' + ') || '—';
}

function dropLabel(refs) {
  const parts = [];
  if (refs.includes('photo')) parts.push('JPG / PNG');
  if (refs.includes('video')) parts.push('MP4 / WEBM');
  if (refs.includes('audio')) parts.push('MP3 / WAV');
  return parts.join(' / ');
}

// ---------- референсы ----------
const dz = $('dropzone');
$('pickLink').addEventListener('click', (e) => { e.preventDefault(); $('refsInput').click(); });
dz.addEventListener('click', () => $('refsInput').click());
dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('drag'); });
dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
dz.addEventListener('drop', (e) => {
  e.preventDefault(); dz.classList.remove('drag');
  addRefs([...e.dataTransfer.files]);
});
$('refsInput').addEventListener('change', (e) => {
  addRefs([...e.target.files]);
  e.target.value = '';
});

function addRefs(files) {
  const m = state.selected;
  for (const f of files) {
    if (state.refs.length >= state.maxRefs) { toast('больше ' + state.maxRefs + ' файлов нельзя', true); break; }
    const isPhoto = /^image\//.test(f.type);
    const isVideo = /^video\//.test(f.type);
    const isAudio = /^audio\//.test(f.type) || /\.(mp3|wav|m4a)$/i.test(f.name);
    if (!isPhoto && !isVideo && !isAudio) { toast(`${f.name} — не фото, не видео и не аудио`, true); continue; }
    const kind = isAudio ? 'audio' : isVideo ? 'video' : 'photo';
    if (m && !m.refs.includes(kind)) {
      toast(`${m.name} не принимает ${kind === 'audio' ? 'аудио' : kind === 'video' ? 'видео' : 'фото'}`, true);
      continue;
    }
    state.refs.push(f);
  }
  renderRefs();
}

function renderRefs() {
  $('refsList').innerHTML = state.refs.map((f, i) => {
    const isVideo = /^video\//.test(f.type);
    const isAudio = /^audio\//.test(f.type) || /\.(mp3|wav|m4a)$/i.test(f.name);
    const kind = isAudio ? 'аудио' : isVideo ? 'video' : 'photo';
    const thumb = isVideo ? `<div class="ref-chip">▶</div>`
      : isAudio ? `<div class="ref-chip">♪</div>`
      : `<img src="${URL.createObjectURL(f)}">`;
    return `<div class="ref-chip">
      ${thumb}
      <div>
        <div class="ref-kind">${kind}</div>
        <div>${f.name.length > 26 ? f.name.slice(0, 24) + '…' : f.name}</div>
      </div>
      <span class="rm" data-i="${i}">×</span>
    </div>`;
  }).join('');
  document.querySelectorAll('.refs-list .rm').forEach(el =>
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      state.refs.splice(+el.dataset.i, 1);
      renderRefs();
    }));
}

function validateRefs() { renderRefs(); }

// ---------- генерация ----------
$('generateBtn').addEventListener('click', async () => {
  const m = state.selected;
  if (!m) { toast('выбери модель', true); return; }
  const prompt = $('promptInput').value.trim();
  if (!prompt) { toast('напиши промпт', true); return; }

  const fd = new FormData();
  fd.append('model', m.id);
  fd.append('prompt', prompt);
  fd.append('duration', $('durationSel').value);
  fd.append('ratio', $('ratioSel').value);
  fd.append('quality', $('qualitySel').value);
  state.refs.forEach(f => fd.append('refs', f));

  $('generateBtn').disabled = true;
  try {
    const res = await fetch('/api/generate', { method: 'POST', headers: headers(), body: fd });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    state.activeJob = body.job;
    state.refs = [];
    renderRefs();
    showProgress(body.job);
    toast('генерация поставлена в очередь');
    loadHistory();
  } catch (e) {
    toast(e.message, true);
  } finally {
    $('generateBtn').disabled = false;
  }
});

function showProgress(job) {
  $('progressPanel').hidden = false;
  $('progModel').textContent = `${job.modelName} · ${job.duration}с · ${job.ratio}${job.quality ? ' · ' + job.quality : ''}`;
  const st = $('progStatus');
  st.textContent = job.status;
  st.className = 'job-status ' + job.status;
  const fill = $('progFill');
  fill.className = 'progress-fill' + (job.status === 'done' ? ' done' : job.status === 'error' ? ' error' : '');
  if (job.status === 'queued') fill.style.width = '10%';
  if (job.status === 'running') fill.style.width = '55%';

  const msg = $('progMsg');
  msg.className = 'progress-msg' + (job.status === 'error' ? ' error' : '');
  let text = job.status === 'error' ? (job.error || 'ошибка') : (job.progress || '');
  if (job.status === 'done' && job.tookSec) text = `готово за ${fmtDur(job.tookSec)}`;
  msg.textContent = text;

  const actions = $('progActions');
  const video = $('progVideo');
  actions.innerHTML = '';
  if (job.status === 'done' && job.hasVideo) {
    video.hidden = false;
    video.src = `/api/jobs/${job.id}/video`;
    const dl = document.createElement('a');
    dl.href = `/api/jobs/${job.id}/video?download=1`;
    dl.className = 'btn-primary';
    dl.textContent = 'Скачать MP4';
    actions.appendChild(dl);
    fill.style.width = '100%';
  } else if (job.status === 'error') {
    const retry = document.createElement('button');
    retry.className = 'btn-ghost';
    retry.textContent = 'Повторить';
    retry.onclick = async () => {
      retry.disabled = true;
      try {
        const r = await api(`/api/jobs/${job.id}/retry`, { method: 'POST' });
        state.activeJob = r.job;
        showProgress(r.job);
        loadHistory();
      } catch (e) {
        retry.disabled = false;
        toast(e.message, true);
      }
    };
    actions.appendChild(retry);
  } else {
    video.hidden = true;
    video.removeAttribute('src');
  }
}

// ---------- SSE ----------
function connectSSE() {
  const es = new EventSource('/api/events');
  es.onmessage = (e) => {
    try {
      const msg = JSON.parse(e.data);
      if (msg.type === 'job') {
        if (state.activeJob && msg.job.id === state.activeJob.id) {
          state.activeJob = msg.job;
          showProgress(msg.job);
        }
        const i = state.jobs.findIndex(j => j.id === msg.job.id);
        if (i >= 0) { state.jobs[i] = msg.job; renderHistory(); }
      }
      if (msg.type === 'queue') {
        $('queueHint').textContent = msg.running ? `в работе: ${msg.running}` : '';
      }
      if (msg.type === 'login') {
        if (msg.stage === 'needCode') openLoginModal(msg.account);
        if (msg.loggedIn) { closeLoginModal(); toast('вход в vivago выполнен'); }
        loadStatus();
      }
    } catch {}
  };
  es.onerror = () => { setTimeout(connectSSE, 5000); };
}

// ---------- история ----------
async function loadHistory() {
  try {
    const data = await api('/api/jobs?limit=100');
    state.jobs = data.jobs;
    renderHistory();
  } catch (e) {
    $('jobsList').innerHTML = `<div class="empty">${e.message}</div>`;
  }
}

function renderHistory() {
  const list = $('jobsList');
  if (!state.jobs.length) { list.innerHTML = '<div class="empty">пока пусто</div>'; return; }
  list.innerHTML = state.jobs.map(j => `
    <div class="job-row">
      <div class="grow">
        <div class="job-title">${j.modelName} · ${j.duration}с · ${j.ratio}${j.quality ? ' · ' + j.quality : ''}</div>
        <div class="job-sub">${j.prompt}</div>
        <div class="job-sub">${fmtTime(j.createdAt)} · ${j.refs.length} реф. · ${j.source}${j.tookSec ? ' · сделано за ' + fmtDur(j.tookSec) : ''}</div>
      </div>
      <span class="job-state ${j.status}">${j.status === 'done' ? 'готово' + (j.tookSec ? ' · ' + fmtDur(j.tookSec) : '') : j.status === 'error' ? 'ошибка' : j.status === 'running' ? 'идёт' : 'в очереди'}</span>
      <div class="row-actions">
        ${j.hasVideo ? `<a class="btn-ghost" href="/api/jobs/${j.id}/video?download=1">скачать</a>` : ''}
        ${j.hasVideo ? `<button class="btn-ghost" data-view-video="${j.id}">смотреть</button>` : ''}
        <button class="btn-ghost btn-danger" data-del="${j.id}">✕</button>
      </div>
    </div>`).join('');

  list.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
    try { await api(`/api/jobs/${b.dataset.del}`, { method: 'DELETE' }); loadHistory(); }
    catch (e) { toast(e.message, true); }
  }));
  list.querySelectorAll('[data-view-video]').forEach(b => b.addEventListener('click', () => {
    window.open(`/api/jobs/${b.dataset.viewVideo}/video`, '_blank');
  }));
}

$('refreshHistory').addEventListener('click', loadHistory);

// ---------- ключи ----------
async function loadKeys() {
  try {
    const data = await api('/api/keys');
    const list = $('keysList');
    if (!data.keys.length) { list.innerHTML = '<div class="empty">ключей пока нет</div>'; return; }
    list.innerHTML = data.keys.map(k => `
      <div class="key-row">
        <div class="grow">
          <div class="job-title">${k.name}</div>
          <div class="key-mask">${k.masked}</div>
          <div class="job-sub">вызовов: ${k.calls} · последний: ${k.lastUsedAt ? fmtTime(k.lastUsedAt) : '—'} · создан: ${fmtTime(k.createdAt)}</div>
        </div>
        <button class="btn-ghost btn-danger" data-delkey="${k.id}">удалить</button>
      </div>`).join('');
    list.querySelectorAll('[data-delkey]').forEach(b => b.addEventListener('click', async () => {
      try { await api('/api/keys/' + b.dataset.delkey, { method: 'DELETE' }); loadKeys(); }
      catch (e) { toast(e.message, true); }
    }));
  } catch (e) {
    $('keysList').innerHTML = `<div class="empty">${e.message}</div>`;
  }
}

$('createKeyBtn').addEventListener('click', async () => {
  try {
    const data = await api('/api/keys', {
      method: 'POST', json: true,
      body: JSON.stringify({ name: $('keyName').value.trim() }),
    });
    $('keyNew').hidden = false;
    $('keyNew').textContent = 'новый ключ: ' + data.key.key;
    navigator.clipboard?.writeText(data.key.key);
    $('keyName').value = '';
    toast('ключ создан и скопирован');
    loadKeys();
  } catch (e) { toast(e.message, true); }
});

// ---------- ввод кода с почты ----------
function openLoginModal(account) {
  $('loginMail').textContent = account || 'аккаунта';
  $('loginCode').value = '';
  $('loginModal').hidden = false;
  // сразу запрашиваем код у vivago (капча + письмо) — иначе письмо не придёт
  $('loginCodeStatus').textContent = 'запрашиваю код у vivago…';
  api('/api/relogin', { method: 'POST', json: true }).then(() => {
    if ($('loginModal').hidden) return;
    $('loginCodeStatus').textContent = 'письмо с кодом отправляется на почту — жди до 30 секунд';
  }).catch(e => {
    if (!$('loginModal').hidden) $('loginCodeStatus').textContent = 'не удалось запросить код: ' + e.message;
  });
}
function closeLoginModal() { $('loginModal').hidden = true; }

$('sendCodeBtn').addEventListener('click', async () => {
  const code = $('loginCode').value.trim();
  if (!code) { $('loginCodeStatus').textContent = 'введи код'; return; }
  $('sendCodeBtn').disabled = true;
  $('loginCodeStatus').textContent = 'отправляю…';
  try {
    await api('/api/login-code', { method: 'POST', json: true, body: JSON.stringify({ code }) });
    $('loginCodeStatus').textContent = 'код принят, завершаю вход…';
    setTimeout(() => {
      if (!$('loginModal').hidden) $('loginCodeStatus').textContent = 'если вход не завершился — код, возможно, устарел, нажми «Войти» ещё раз';
    }, 8000);
  } catch (e) {
    $('loginCodeStatus').textContent = e.message;
  } finally {
    $('sendCodeBtn').disabled = false;
  }
});

// ---------- статус ----------
async function loadStatus() {
  try {
    const s = await api('/api/status');
    $('statusDot').className = 'dot ' + (s.loggedIn ? 'on' : 'off');
    $('statusText').textContent = s.loggedIn
      ? `аккаунт: ${s.account}` : (s.loginStage === 'needCode' ? 'нужен код с почты' : 'нет логина vivago');
    $('queueHint').textContent = s.queue.running ? `в работе: ${s.queue.running}` : '';
    if (s.loginStage === 'needCode' && $('loginModal').hidden) openLoginModal(s.account);
    if (s.loggedIn) closeLoginModal();
    if (s.loginStage === 'needCode' && !$('loginModal').hidden && s.loginError) {
      $('loginCodeStatus').textContent = 'ошибка запроса кода: ' + s.loginError;
    } else if (s.loginStage === 'needCode' && !$('loginModal').hidden && s.codeRequested && !$('loginCodeStatus').textContent) {
      $('loginCodeStatus').textContent = 'письмо с кодом отправлено — проверь почту';
    }
  } catch (e) {
    $('statusDot').className = 'dot off';
    $('statusText').textContent = 'нет связи с сервером';
  }
}

// ---------- настройки ----------
function openSettings() {
  $('adminTokenInput').value = state.token;
  $('settingsModal').hidden = false;
}
$('settingsBtn').addEventListener('click', openSettings);
$('closeSettings').addEventListener('click', () => ($('settingsModal').hidden = true));
$('saveSettings').addEventListener('click', () => {
  state.token = $('adminTokenInput').value.trim();
  localStorage.setItem('adminToken', state.token);
  $('settingsModal').hidden = true;
  toast('токен сохранён');
  loadStatus();
  loadHistory();
});

// ---------- старт ----------
loadModels();
loadStatus();
loadHistory();
connectSSE();
setInterval(loadStatus, 15000);
