// 所有可配置项都从环境变量读（.env 由 node --env-file 载入）。这里只放默认值和解析。
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_DIR = resolve(APP_DIR, '..');
export const SERVICE_NAME = 'tk-follow-workbench';

const num = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && String(value ?? '').trim() !== '' ? n : fallback;
};
const list = (value) => String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
const bool = (value, fallback = false) => (value == null || value === '' ? fallback : !/^(0|false|no|off)$/i.test(String(value)));

export function loadConfig(env = process.env) {
  const dataDir = resolve(APP_DIR, env.DATA_DIR || 'data');
  const arkKeys = [...new Set([...list(env.ARK_API_KEYS), ...list(env.ARK_API_KEY)])];
  const arkBase = (env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, '');
  return {
    port: num(env.PORT, 4320),
    host: env.HOST || '0.0.0.0',
    publicUrl: env.PUBLIC_URL || '',
    accessToken: String(env.ACCESS_TOKEN || '').trim(),
    supervised: env.AGENT_SUPERVISED === '1',
    // 主机本机（127.0.0.1）调接口不用登录：给健康检查、诊断脚本用。设 0 关掉。
    trustLoopback: bool(env.TRUST_LOOPBACK, true),
    dataDir,
    dbFile: env.DB_FILE ? resolve(APP_DIR, env.DB_FILE) : resolve(dataDir, 'workbench.sqlite'),
    logDir: resolve(APP_DIR, env.LOG_DIR || 'logs'),
    repoDataDir: resolve(REPO_DIR, env.REPO_DATA_DIR || '产品自动化文件整理'),

    ego: {
      command: env.EGO_COMMAND || 'ego-browser',
      appName: env.EGO_APP_NAME || 'Ego Lite',
      autoLaunch: bool(env.EGO_AUTO_LAUNCH, true),
      timeoutMs: num(env.EGO_TIMEOUT_MS, 60_000),
      spacePrefix: env.EGO_SPACE_PREFIX || 'tkf',
      disabled: bool(env.EGO_DISABLED, false),
    },
    echotik: {
      base: (env.ECHOTIK_BASE || 'https://echotik.live').replace(/\/$/, ''),
      region: env.ECHOTIK_REGION || 'US',
      paceMs: num(env.ECHOTIK_PACE_MS, 1000),
      // 每查完这么多页整体休息一下（按账号算，不按窗口算）
      pagesPerRest: num(env.ECHOTIK_PAGES_PER_REST, 20),
      restMs: num(env.ECHOTIK_REST_MS, 60_000),
      // 详情页 UI 采集（echotik.detail）：每批几款（一批一个 ego-browser 进程）、批间休息（±20% 抖动）、
      // 每款超时、区间最长天数（工具包核验过 183 天）
      detail: {
        batch: Math.max(1, num(env.ECHOTIK_DETAIL_BATCH, 10)),
        restMs: Math.max(0, num(env.ECHOTIK_DETAIL_REST_MS, 20_000)),
        itemTimeoutMs: Math.max(30_000, num(env.ECHOTIK_DETAIL_ITEM_TIMEOUT_MS, 90_000)),
        maxDays: Math.max(1, num(env.ECHOTIK_DETAIL_MAX_DAYS, 183)),
      },
    },
    python: {
      bin: env.PYTHON_BIN || 'python3',
      skillsDir: env.SKILLS_DIR ? resolve(APP_DIR, env.SKILLS_DIR) : resolve(dataDir, 'skills'),
      timeoutMs: num(env.PYTHON_TIMEOUT_MS, 6 * 3600_000),
    },
    seedream: {
      keys: arkKeys,
      baseUrl: arkBase,
      model: env.SEEDREAM_MODEL || 'doubao-seedream-5-5-261028',
      label: env.SEEDREAM_LABEL || '火山方舟 Seedream 5.5',
      qualities: list(env.SEEDREAM_QUALITIES || '1K,1.5K,2K'),
      defaultQuality: env.SEEDREAM_DEFAULT_QUALITY || '1.5K',
      defaultSize: env.SEEDREAM_DEFAULT_SIZE || '3:4',
      minPixels: num(env.SEEDREAM_MIN_PIXELS, 921_600),
      maxPixels: num(env.SEEDREAM_MAX_PIXELS, 4_624_220),
      maxRefs: num(env.SEEDREAM_MAX_REFS, 10),
      maxRefBytes: num(env.SEEDREAM_MAX_REF_MB, 25) * 1024 * 1024,
      watermark: bool(env.SEEDREAM_WATERMARK, false),
      outputFormat: (env.SEEDREAM_OUTPUT_FORMAT || 'png').toLowerCase(),
      concurrency: Math.max(1, num(env.SEEDREAM_CONCURRENCY, 6)),
      timeoutMs: num(env.IMAGE_GENERATE_TIMEOUT_SECONDS, 600) * 1000,
    },
    llm: {
      baseUrl: (env.LLM_BASE_URL || arkBase).replace(/\/$/, ''),
      apiKey: env.LLM_API_KEY || arkKeys[0] || '',
      model: env.LLM_MODEL || '',
      visionModel: env.VLM_MODEL || env.LLM_MODEL || '',
      timeoutMs: num(env.LLM_TIMEOUT_MS, 90_000),
      concurrency: Math.max(1, num(env.LLM_CONCURRENCY, 4)),
      // 元/百万 tokens，只用来做花费预估
      priceIn: num(env.LLM_PRICE_IN, 0.8),
      priceOut: num(env.LLM_PRICE_OUT, 8),
    },
    dingtalkWebhook: env.DINGTALK_WEBHOOK || '',
    fx: num(env.FX_USD_CNY, 6.8),
  };
}

/** 给页面看的配置：不含任何密钥，只说有没有。 */
export function publicConfig(config) {
  return {
    port: config.port,
    seedream: {
      configured: config.seedream.keys.length > 0, keyCount: config.seedream.keys.length, model: config.seedream.model, label: config.seedream.label,
      qualities: config.seedream.qualities, defaultQuality: config.seedream.defaultQuality, defaultSize: config.seedream.defaultSize,
      minPixels: config.seedream.minPixels, maxPixels: config.seedream.maxPixels, maxRefs: config.seedream.maxRefs,
      maxRefMb: Math.round(config.seedream.maxRefBytes / 1024 / 1024), outputFormat: config.seedream.outputFormat, watermark: config.seedream.watermark,
      concurrency: config.seedream.concurrency,
    },
    llm: { configured: Boolean(config.llm.apiKey && config.llm.model), model: config.llm.model, visionConfigured: Boolean(config.llm.apiKey && config.llm.visionModel), visionModel: config.llm.visionModel },
    ego: { command: config.ego.command, appName: config.ego.appName, disabled: config.ego.disabled },
    echotik: { base: config.echotik.base, region: config.echotik.region, detail: { batch: config.echotik.detail.batch, restMs: config.echotik.detail.restMs, maxDays: config.echotik.detail.maxDays } },
    python: { bin: config.python.bin, skillsDir: config.python.skillsDir },
    fx: config.fx,
    dingtalk: Boolean(config.dingtalkWebhook),
  };
}
