const fs = require('fs');
const path = require('path');

// Простой загрузчик .env без зависимостей (для локального запуска).
try {
  const envPath = path.join(__dirname, '..', '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !(m[1] in process.env)) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    }
  }
} catch {}

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));

// Все модели генератора.
// durations — конкретные длительности, которые принимает модель (из конфига vivago)
// refs: 'photo' / 'video' / 'audio' — какие референсы принимаются
// alias — как модель называть В ПРОМПТЕ vivago (точное английское имя агент не всегда понимает)
// qualities — варианты качества, которые предлагает модель
const STD_Q = ['720p', '1080p', '4K'];
const MODELS = [
  { id: 'seedance-2.0',      name: 'Seedance 2.0',      alias: 'сиденс 2',          durations: [5,10,15],    fixed: false, refs: ['photo', 'video', 'audio'], qualities: ['480p','720p','1080p','4K'] },
  { id: 'seedance-2.0-fast', name: 'Seedance 2.0 fast', alias: 'сиденс 2 фаст',     durations: [5,10,15],    fixed: false, refs: ['photo', 'video', 'audio'], qualities: ['480p','720p'] },
  { id: 'seedance-2.5',      name: 'Seedance 2.5',      alias: 'сиденс 2.5',        durations: [5,10,15,20,25,30], fixed: false, refs: ['photo', 'video', 'audio'], qualities: ['480p','720p','1080p'] },
  { id: 'omniflash-1.1',     name: 'Omniflash 1.1',     alias: 'омнифлэш 1.1',      durations: [5,10],       fixed: false, refs: ['photo', 'video', 'audio'], qualities: ['720p', '1080p'] },
  { id: 'omniflash-1.2',     name: 'Omniflash 1.2',     alias: 'омнифлэш 1.2',      durations: [5,10,15],    fixed: false, refs: ['photo', 'video', 'audio'], qualities: ['720p', '1080p'] },
  { id: 'veo-3.1-fast',      name: 'Veo 3.1 fast',      alias: 'вео 3.1 фаст',      durations: [4,6,8],      fixed: false, refs: ['photo'], qualities: ['720p','1080p','4K'] },
  { id: 'veo-3.1-lite',      name: 'Veo 3.1 lite',      alias: 'вео 3.1 лайт',      durations: [4,6,8],      fixed: false, refs: ['photo'], qualities: ['720p','1080p','4K'] },
  { id: 'veo-3.1-quality',   name: 'Veo 3.1 quality',   alias: 'вео 3.1 качество',  durations: [4,6,8],      fixed: false, refs: ['photo'], qualities: ['720p','1080p','4K'] },
  { id: 'wan-3.0',           name: 'Wan 3.0',           alias: 'ван 3.0',           durations: [5,10,15,20,25,30], fixed: false, refs: ['photo', 'video', 'audio'], qualities: STD_Q },
  { id: 'wan-3.0-prime',     name: 'Wan 3.0 prime',     alias: 'ван 3.0 прайм',     durations: [5,10,15,20,25,30], fixed: false, refs: ['photo', 'video', 'audio'], qualities: STD_Q },
  { id: 'flux-3-max',        name: 'Flux 3 max',        alias: 'флюкс 3 макс',      durations: [5,10,15,20], fixed: false, refs: ['photo', 'video', 'audio'], qualities: STD_Q },
  { id: 'flux-3',            name: 'Flux 3',            alias: 'флюкс 3',           durations: [5,10,15,20], fixed: false, refs: ['photo', 'video', 'audio'], qualities: STD_Q },
  { id: 'kling-4',           name: 'Kling 4',           alias: 'клинг 4',           durations: [5,10,15,20,25,30], fixed: false, refs: ['photo', 'video', 'audio'], qualities: STD_Q },
  { id: 'kling-3',           name: 'Kling 3',           alias: 'клинг 3',           durations: [5,10,15,20,25,30], fixed: false, refs: ['photo', 'video', 'audio'], qualities: STD_Q },
];

const DURATION_STEPS = [5, 10, 15, 20, 25, 30];

const RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4'];

const MAX_REFS = 8;

function durationsFor(model) {
  if (Array.isArray(model.durations) && model.durations.length) return model.durations;
  if (model.fixed) return [model.fixedDuration];
  const list = DURATION_STEPS.filter(d => d <= (model.maxDuration || 30));
  return list;
}

module.exports = {
  DATA_DIR,
  PORT: parseInt(process.env.PORT || '3000', 10),
  ADMIN_TOKEN: process.env.ADMIN_TOKEN || '',

  VIVAGO_EMAIL: process.env.VIVAGO_EMAIL || 'rubuks.bobus@mail.ru',
  VIVAGO_PASSWORD: process.env.VIVAGO_PASSWORD || '',
  VIVAGO_LOGIN_URL: process.env.VIVAGO_LOGIN_URL || 'https://dev.vivago.ai/agent/login',
  VIVAGO_CLIENT_URL: process.env.VIVAGO_CLIENT_URL || 'https://dev.vivago.ai/agent/home',

  PEAK_API_KEY: process.env.PEAK_API_KEY || 'pk_519b3ef13b62e631ed72948933517df4d3a34d10f03c102d',
  PEAK_API_URL: process.env.PEAK_API_URL || 'https://api.peak.fo',
  PROXY: process.env.PROXY || '',

  GEN_TIMEOUT_MS: parseInt(process.env.GEN_TIMEOUT_MS || '1200000', 10),

  MODELS,
  RATIOS,
  DURATION_STEPS,
  MAX_REFS,
  durationsFor,
  getModel: (id) => MODELS.find(m => m.id === id),
};
