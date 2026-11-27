// Параллельный запуск: каждая генерация сразу стартует в СВОЁЙ вкладке (= свой чат vivago).
// Очереди нет — можно гонять несколько генераций одновременно.

const bus = require('./bus');
const store = require('./store');
const vivago = require('./vivago');

const active = new Map(); // jobId -> promise

function fmtDur(sec) {
  if (sec < 60) return `${sec}с`;
  const m = Math.floor(sec / 60), s = sec % 60;
  return s ? `${m}м ${s}с` : `${m}м`;
}

function enqueue(jobId) {
  if (active.has(jobId)) return;
  const p = runOne(jobId).finally(() => {
    active.delete(jobId);
    bus.emit('queue', stats());
  });
  active.set(jobId, p);
  bus.emit('queue', stats());
}

async function runOne(jobId) {
  const job = store.getJob(jobId);
  if (!job) return;

  const t0 = Date.now();
  store.updateJob(jobId, { status: 'running', startedAt: t0, progress: 'запускаю…' });
  bus.emit('job', store.getJob(jobId));

  try {
    vivago.setBusy(true); // keepAlive не должен дёргать страницы во время генерации
    const file = await vivago.generate(job, (msg) => {
      store.updateJob(jobId, { progress: msg });
      bus.emit('job', store.getJob(jobId));
    });
    const took = Math.max(1, Math.round((Date.now() - t0) / 1000));
    store.updateJob(jobId, {
      status: 'done',
      video: file,
      finishedAt: Date.now(),
      tookSec: took,
      progress: `готово за ${fmtDur(took)}`,
    });
    console.log(`[queue] джоба ${jobId} готова за ${fmtDur(took)}: ${file}`);
  } catch (e) {
    console.error(`[queue] джоба ${jobId} упала:`, e.message);
    const took = Math.max(1, Math.round((Date.now() - t0) / 1000));
    store.updateJob(jobId, {
      status: 'error',
      error: String(e.message || e),
      finishedAt: Date.now(),
      tookSec: took,
      progress: `ошибка после ${fmtDur(took)}`,
    });
  } finally {
    vivago.setBusy(false);
    bus.emit('job', store.getJob(jobId));
  }
}

function stats() {
  return { pending: 0, running: active.size };
}

module.exports = { enqueue, stats };