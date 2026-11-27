const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const cfg = require('./config');
const store = require('./store');
const bus = require('./bus');
const queue = require('./queue');
const vivago = require('./vivago');
const captcha = require('./captcha');

const router = express.Router();

// ---------- утилиты ----------

function auth(req, res, next) {
  const apiKey = req.get('x-api-key');
  if (apiKey) {
    const key = store.findKey(apiKey);
    if (!key) return res.status(401).json({ error: 'неверный api ключ' });
    store.touchKey(key);
    req.client = { type: 'api', key };
    return next();
  }
  const admin = req.get('x-admin-token');
  if (!cfg.ADMIN_TOKEN) {
    req.client = { type: 'admin' };
    return next();
  }
  if (admin === cfg.ADMIN_TOKEN) {
    req.client = { type: 'admin' };
    return next();
  }
  return res.status(401).json({ error: 'нужен X-Admin-Token или X-API-Key' });
}

function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    model: job.model,
    modelName: job.modelName,
    duration: job.duration,
    ratio: job.ratio,
    quality: job.quality || null,
    prompt: job.prompt,
    fullPrompt: job.fullPrompt,
    status: job.status,
    progress: job.progress,
    error: job.error || null,
    refs: (job.refs || []).map(r => ({ name: r.name, type: r.type })),
    createdAt: job.createdAt,
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
    tookSec: job.tookSec || (job.startedAt && job.finishedAt ? Math.round((job.finishedAt - job.startedAt) / 1000) : null),
    source: job.source,
    hasVideo: job.status === 'done' && !!job.video,
  };
}

const upload = multer({
  storage: multer.diskStorage({
    destination: path.join(cfg.DATA_DIR, 'uploads', 'tmp'),
    filename: (req, file, cb) => cb(null, crypto.randomUUID() + path.extname(file.originalname || '')),
  }),
  limits: { fileSize: 512 * 1024 * 1024, files: cfg.MAX_REFS },
});

// ---------- публичная конфигурация ----------

router.get('/api/models', (req, res) => {
  res.json({
    models: cfg.MODELS.map(m => ({
      id: m.id,
      name: m.name,
      fixed: !!m.fixed,
      fixedDuration: m.fixedDuration || null,
      maxDuration: m.maxDuration || null,
      durations: cfg.durationsFor(m),
      refs: m.refs,
      qualities: m.qualities || ['1080p'],
    })),
    ratios: cfg.RATIOS,
    maxRefs: cfg.MAX_REFS,
    authRequired: !!cfg.ADMIN_TOKEN,
  });
});

// ---------- статус ----------

let balanceCache = { at: 0, data: null };

router.get('/api/status', auth, async (req, res) => {
  let balance = null;
  if (Date.now() - balanceCache.at > 5 * 60 * 1000 || !balanceCache.data) {
    balanceCache = { at: Date.now(), data: await captcha.peakBalance() };
  }
  balance = balanceCache.data;
  res.json({
    loggedIn: !!store.getMeta('status', {}).loggedIn,
    loginStage: store.getMeta('status', {}).loginStage || 'idle',
    account: store.getMeta('status', {}).account || cfg.VIVAGO_EMAIL,
    loginError: store.getMeta('status', {}).error || null,
    codeRequested: vivago.hasCodeWaiter() || vivago.hasPendingCode(),
    queue: queue.stats(),
    jobs: store.listJobs(200).length,
    keys: store.listKeys().length,
    peak: balance && balance.success ? balance : null,
    startedAt: store.getMeta('startedAt'),
  });
});

// ---------- генерация ----------

router.post('/api/generate', auth, (req, res) => {
  upload.array('refs', cfg.MAX_REFS)(req, res, (err) => {
    if (err) return res.status(400).json({ error: 'ошибка загрузки файлов: ' + err.message });

    const files = req.files || [];
    try {
      const model = cfg.getModel(req.body.model);
      if (!model) {
        files.forEach(f => fs.rmSync(f.path, { force: true }));
        return res.status(400).json({ error: 'неизвестная модель' });
      }

      const prompt = (req.body.prompt || '').trim();
      if (!prompt) {
        files.forEach(f => fs.rmSync(f.path, { force: true }));
        return res.status(400).json({ error: 'промпт пустой' });
      }

      // длительность
      let duration;
      const allowed = cfg.durationsFor(model);
      if (model.fixed) {
        duration = model.fixedDuration;
      } else {
        duration = parseInt(req.body.duration, 10);
        if (!duration || !allowed.includes(duration)) {
          files.forEach(f => fs.rmSync(f.path, { force: true }));
          return res.status(400).json({ error: `длительность: ${allowed.join(', ')} секунд` });
        }
      }

      const ratio = cfg.RATIOS.includes(req.body.ratio) ? req.body.ratio : '16:9';
      const qualities = model.qualities || ['1080p'];
      const quality = qualities.includes(req.body.quality) ? req.body.quality : qualities[0];

      // проверяем типы референсов под модель
      for (const f of files) {
        const isPhoto = /^image\//.test(f.mimetype);
        const isVideo = /^video\//.test(f.mimetype);
        const isAudio = /^audio\//.test(f.mimetype) || /\.(mp3|wav|m4a)$/i.test(f.originalname || '');
        const kind = isAudio ? 'audio' : isVideo ? 'video' : 'photo';
        const ok = model.refs.includes(kind);
        if (!ok) {
          files.forEach(x => fs.rmSync(x.path, { force: true }));
          return res.status(400).json({
            error: `${model.name} не принимает этот тип референсов (${f.mimetype}). Разрешено: ${model.refs.join(', ')}`,
          });
        }
      }

      const id = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
      const uploadDir = path.join(cfg.DATA_DIR, 'uploads', id);
      fs.mkdirSync(uploadDir, { recursive: true });

      const refs = files.map((f, i) => {
        const dest = path.join(uploadDir, `${i}${path.extname(f.originalname || f.filename || '') || ''}`);
        fs.renameSync(f.path, dest);
        const isAudio = /^audio\//.test(f.mimetype) || /\.(mp3|wav|m4a)$/i.test(f.originalname || '');
        return {
          path: dest,
          name: f.originalname || `ref-${i}`,
          type: isAudio ? 'audio' : /^video\//.test(f.mimetype) ? 'video' : 'photo',
        };
      });

      const job = {
        id,
        model: model.id,
        modelName: model.name,
        duration,
        ratio,
        quality,
        prompt,
        fullPrompt: vivago.buildPrompt(model, prompt, duration, ratio, quality),
        refs,
        uploadDir,
        status: 'queued',
        progress: 'в очереди',
        createdAt: Date.now(),
        source: req.client.type === 'api' ? `api:${req.client.key.name}` : 'site',
      };

      store.addJob(job);
      queue.enqueue(id);
      res.json({ job: publicJob(job) });
    } catch (e) {
      files.forEach(f => fs.rmSync(f.path, { force: true }));
      res.status(500).json({ error: e.message });
    }
  });
});

// ---------- джобы ----------

router.get('/api/jobs', auth, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit || '50', 10) || 50, 200);
  res.json({ jobs: store.listJobs(limit).map(publicJob) });
});

router.get('/api/jobs/:id', auth, (req, res) => {
  const job = store.getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'не найдено' });
  res.json({ job: publicJob(job) });
});

// повтор упавшей джобы — те же референсы и параметры, файлы ещё на диске
router.post('/api/jobs/:id/retry', auth, (req, res) => {
  const job = store.getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'нет джобы' });
  if (job.status === 'queued' || job.status === 'running') return res.json({ job: publicJob(job) });
  if (job.status === 'done') return res.status(400).json({ error: 'джоба уже готова' });
  if (job.refs && job.refs.length && job.uploadDir && !fs.existsSync(job.uploadDir)) {
    return res.status(400).json({ error: 'файлы референсов удалены — загрузи заново' });
  }
  store.updateJob(job.id, {
    status: 'queued', progress: 'в очереди', error: null,
    video: null, startedAt: null, finishedAt: null, tookSec: null,
  });
  queue.enqueue(job.id);
  res.json({ job: publicJob(store.getJob(job.id)) });
});

router.get('/api/jobs/:id/video', auth, (req, res) => {
  const job = store.getJob(req.params.id);
  if (!job || !job.video || !fs.existsSync(job.video)) {
    return res.status(404).json({ error: 'видео ещё нет' });
  }
  if (req.query.download) {
    res.download(job.video, `viva-gen-${job.id}.mp4`);
  } else {
    res.sendFile(job.video);
  }
});

router.delete('/api/jobs/:id', auth, (req, res) => {
  const ok = store.removeJob(req.params.id);
  res.json({ ok });
});

// ---------- api ключи (для внешних приложений) ----------

router.get('/api/keys', auth, (req, res) => {
  res.json({
    keys: store.listKeys().map(k => ({
      id: k.id,
      name: k.name,
      masked: k.key.slice(0, 7) + '…' + k.key.slice(-4),
      createdAt: k.createdAt,
      calls: k.calls || 0,
      lastUsedAt: k.lastUsedAt,
    })),
  });
});

router.post('/api/keys', auth, (req, res) => {
  const key = store.addKey((req.body && req.body.name) || 'без имени');
  res.json({ key: { id: key.id, name: key.name, key: key.key } });
});

router.delete('/api/keys/:id', auth, (req, res) => {
  res.json({ ok: store.removeKey(req.params.id) });
});

// ---------- ввод кода с почты для входа в vivago ----------

router.post('/api/login-code', auth, (req, res) => {
  try {
    vivago.submitLoginCode(req.body && req.body.code);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---------- принудительный логин (фоном: капча → письмо с кодом → ждём код) ----------

router.post('/api/relogin', auth, (req, res) => {
  vivago.startLoginFlow();
  res.json({ ok: true });
});

// ---------- SSE: живые обновления ----------

router.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write('data: {"type":"hello"}\n\n');

  const onJob = (job) => res.write(`data: ${JSON.stringify({ type: 'job', job: publicJob(job) })}\n\n`);
  const onQueue = (q) => res.write(`data: ${JSON.stringify({ type: 'queue', ...q })}\n\n`);
  const onLogin = (l) => res.write(`data: ${JSON.stringify({ type: 'login', ...l })}\n\n`);
  bus.on('job', onJob);
  bus.on('queue', onQueue);
  bus.on('login', onLogin);
  const keep = setInterval(() => res.write(': ping\n\n'), 25000);

  req.on('close', () => {
    bus.off('job', onJob);
    bus.off('queue', onQueue);
    bus.off('login', onLogin);
    clearInterval(keep);
  });
});

module.exports = router;
