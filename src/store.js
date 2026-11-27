const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR } = require('./config');

const DB_PATH = path.join(DATA_DIR, 'db.json');

let db = { apiKeys: [], jobs: [], meta: {} };
let saveTimer = null;

function ensureDirs() {
  for (const sub of ['', 'uploads', 'uploads/tmp', 'generated', 'browser-profile']) {
    fs.mkdirSync(path.join(DATA_DIR, sub), { recursive: true });
  }
}

function load() {
  ensureDirs();
  if (fs.existsSync(DB_PATH)) {
    try {
      const raw = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
      db = Object.assign({ apiKeys: [], jobs: [], meta: {} }, raw);
    } catch (e) {
      console.error('[store] не удалось прочитать db.json, начинаю с нуля:', e.message);
    }
  }
  // Джобы, которые были в процессе на момент рестарта — помечаем ошибкой.
  // Пути из старых запусков могли быть относительными — приводим к абсолютным.
  let dirty = false;
  const path = require('path');
  for (const job of db.jobs) {
    if (job.video && !path.isAbsolute(job.video)) {
      job.video = path.resolve(job.video);
      dirty = true;
    }
    if (job.status === 'queued' || job.status === 'running') {
      job.status = 'error';
      job.error = 'сервер был перезапущен во время генерации — запусти заново';
      job.finishedAt = Date.now();
      dirty = true;
    }
  }
  if (dirty) saveNow();
}

function saveNow() {
  const tmp = DB_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_PATH);
}

function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 250);
}

// ---- джобы ----

function addJob(job) {
  db.jobs.push(job);
  save();
  return job;
}

function getJob(id) {
  return db.jobs.find(j => j.id === id);
}

function updateJob(id, patch) {
  const job = getJob(id);
  if (!job) return null;
  Object.assign(job, patch);
  save();
  return job;
}

function listJobs(limit = 50) {
  return db.jobs.slice(-limit).reverse();
}

function removeJob(id) {
  const i = db.jobs.findIndex(j => j.id === id);
  if (i === -1) return false;
  const [job] = db.jobs.splice(i, 1);
  save();
  // подчищаем файлы
  try {
    if (job.video) fs.rmSync(job.video, { force: true });
    if (job.uploadDir) fs.rmSync(job.uploadDir, { recursive: true, force: true });
  } catch {}
  return true;
}

// ---- api ключи ----

function addKey(name) {
  const key = {
    id: crypto.randomUUID(),
    key: 'vg_' + crypto.randomBytes(24).toString('hex'),
    name: name || 'без имени',
    createdAt: Date.now(),
    calls: 0,
    lastUsedAt: null,
  };
  db.apiKeys.push(key);
  saveNow();
  return key;
}

function findKey(raw) {
  if (!raw) return null;
  return db.apiKeys.find(k => k.key === raw);
}

function touchKey(key) {
  key.calls = (key.calls || 0) + 1;
  key.lastUsedAt = Date.now();
  save();
}

function removeKey(id) {
  const i = db.apiKeys.findIndex(k => k.id === id);
  if (i === -1) return false;
  db.apiKeys.splice(i, 1);
  saveNow();
  return true;
}

function listKeys() {
  return db.apiKeys;
}

// ---- meta (состояние логина и т.п.) ----

function getMeta(key, fallback = null) {
  return key in db.meta ? db.meta[key] : fallback;
}

function setMeta(key, value) {
  db.meta[key] = value;
  save();
}

load();

module.exports = {
  DATA_DIR,
  addJob, getJob, updateJob, listJobs, removeJob,
  addKey, findKey, touchKey, removeKey, listKeys,
  getMeta, setMeta,
  saveNow,
};
