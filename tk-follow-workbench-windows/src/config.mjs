// 所有可配置项都从环境变量读（.env 由 node --env-file 载入）。这里只放默认值和解析。
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLanUrl } from './providers/llm.mjs';

export const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_DIR = resolve(APP_DIR, '..');
export const SERVICE_NAME = 'tk-follow-workbench';

const num = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && String(value ?? '').trim() !== '' ? n : fallback;
};
const list = (value) => String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
const parseJsonEnv = (value) => {
  if (!String(value || '').trim()) return null;
  try { const v = JSON.parse(value); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { console.warn('LLM_EXTRA_BODY 不是合法的 JSON 对象，已忽略'); return null; }
};
const bool = (value, fallback = false) => (value == null || value === '' ? fallback : !/^(0|false|no|off)$/i.test(String(value)));

export function loadConfig(env = process.env) {
  const dataDir = resolve(APP_DIR, env.DATA_DIR || 'data');
  const arkKeys = [...new Set([...list(env.ARK_API_KEYS), ...list(env.ARK_API_KEY)])];
  const arkBase = (env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, '');
  // 本地模型（LM Studio 原生接口，或局域网地址上的 Strata 等）：默认关思考、超时放长
  const localLlm = (env.LLM_API || '').toLowerCase() === 'lmstudio' || isLanUrl(env.LLM_BASE_URL);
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
      // Windows：Ego Lite 的 exe 或快捷方式（.lnk）完整路径，自动唤起用（安装脚本会找好写进 .env）
      appPath: String(env.EGO_APP_PATH || '').trim().replace(/^"(.*)"$/, '$1'),
      autoLaunch: bool(env.EGO_AUTO_LAUNCH, true),
      timeoutMs: num(env.EGO_TIMEOUT_MS, 60_000),
      spacePrefix: env.EGO_SPACE_PREFIX || 'tkf',
      disabled: bool(env.EGO_DISABLED, false),
    },
    echotik: {
      base: (env.ECHOTIK_BASE || 'https://echotik.live').replace(/\/$/, ''),
      region: env.ECHOTIK_REGION || 'US',
      paceMs: num(env.ECHOTIK_PACE_MS, 5000),
      // 每查完这么多页整体休息一下（按账号算，不按窗口算）
      pagesPerRest: num(env.ECHOTIK_PAGES_PER_REST, 10),
      restMs: num(env.ECHOTIK_REST_MS, 25_000),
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
      bin: env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3'),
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
      // openai = OpenAI 兼容 /chat/completions（Strata、方舟…）；lmstudio = LM Studio 原生 /api/v1/chat
      api: (env.LLM_API || 'openai').toLowerCase(),
      baseUrl: (env.LLM_BASE_URL || arkBase).replace(/\/$/, ''),
      apiKey: env.LLM_API_KEY || (env.LLM_BASE_URL ? '' : arkKeys[0]) || '',
      model: env.LLM_MODEL || '',
      visionModel: env.VLM_MODEL || env.LLM_MODEL || '',
      // 视觉模型走另一个服务时才填（例如本地模型不能看图，视觉改走方舟）
      vision: {
        api: env.VLM_API ? env.VLM_API.toLowerCase() : '',
        baseUrl: (env.VLM_BASE_URL || '').replace(/\/$/, ''),
        apiKey: env.VLM_API_KEY || (env.VLM_BASE_URL && /volces\.com/.test(env.VLM_BASE_URL) ? arkKeys[0] : '') || '',
      },
      // 思考开关：off / low / medium / high / on。LM Studio 原生接口传 reasoning，OpenAI 兼容接口传 reasoning_effort（off → none）。打标一定要 off。
      // 留空时本地模型（lmstudio 或局域网地址）默认 off、云端不传；想用模型默认设置就填 default
      reasoning: ((r) => (r === 'default' ? '' : r || (localLlm ? 'off' : '')))(String(env.LLM_REASONING || '').trim().toLowerCase()),
      // OpenAI 兼容接口附加到请求体的字段（JSON），例如 {"chat_template_kwargs":{"enable_thinking":false}}
      extraBody: parseJsonEnv(env.LLM_EXTRA_BODY),
      // auto：有 schema 用 json_schema，否则 json_object；接口不认时自动降级
      jsonMode: (env.LLM_JSON_MODE || 'auto').toLowerCase(),
      timeoutMs: num(env.LLM_TIMEOUT_MS, localLlm ? 300_000 : 90_000),
      // 同一个模型服务同时在途的请求数（所有任务合计）；本地模型按服务的并行槽数填（Strata 2 槽预设填 2）
      concurrency: Math.max(1, num(env.LLM_CONCURRENCY, 4)),
      // 元/百万 tokens，只用来做花费预估；本地模型填 0，界面改为估时间
      priceIn: num(env.LLM_PRICE_IN, 0.8),
      priceOut: num(env.LLM_PRICE_OUT, 8),
    },
    // 步骤 1「找新品牌」三路 AI 联网搜索（Tavily / Exa / Perplexity & 豆包联网 & 博查）
    aiSearch: {
      tavily: {
        apiKey: String(env.TAVILY_API_KEY || '').trim(),
        baseUrl: (env.TAVILY_BASE_URL || 'https://api.tavily.com/search').replace(/\/$/, ''),
      },
      exa: {
        apiKey: String(env.EXA_API_KEY || '').trim(),
        baseUrl: (env.EXA_BASE_URL || 'https://api.exa.ai').replace(/\/$/, ''),
      },
      perplexity: {
        apiKey: String(env.PERPLEXITY_API_KEY || '').trim(),
        baseUrl: (env.PERPLEXITY_BASE_URL || 'https://api.perplexity.ai').replace(/\/$/, ''),
        model: String(env.PERPLEXITY_MODEL || 'sonar').trim(),
      },
      bocha: {
        apiKey: String(env.BOCHA_API_KEY || '').trim(),
        baseUrl: (env.BOCHA_BASE_URL || 'https://api.bochaai.com/v1/web-search').replace(/\/$/, ''),
      },
      ark: {
        apiKey: String(env.ARK_SEARCH_API_KEY || arkKeys[0] || '').trim(),
        baseUrl: arkBase,
        model: String(env.ARK_SEARCH_MODEL || '').trim(),
      },
      timeoutMs: num(env.AI_SEARCH_TIMEOUT_MS, 45_000),
    },
    // 看图打标的图片：inline = 下载后缩成 JPEG、base64 放进请求（本地模型用这个）；url = 直接给原链接（云端模型自己去取）；
    // host = 下载缩图后传到图床（GEEKAI），把图床链接给模型；auto = LM Studio 原生接口 inline，其余 url
    vlm: {
      imageTransport: (env.VLM_IMAGE_TRANSPORT || 'auto').toLowerCase(),
      imageSide: num(env.VLM_IMAGE_SIDE, 640),
      recheckSide: num(env.VLM_RECHECK_SIDE, 1024),
      recheck: bool(env.VLM_RECHECK, true),
      maxTokens: num(env.VLM_MAX_TOKENS, 320),
    },
    imageHost: {
      uploadUrl: env.GEEKAI_UPLOAD_URL || 'https://geekai.co/api/v1/files',
      apiKey: env.GEEKAI_API_KEY || '',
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
    llm: {
      configured: Boolean((config.llm.apiKey || config.llm.api === 'lmstudio') && config.llm.model), model: config.llm.model,
      visionConfigured: Boolean((config.llm.vision.apiKey || config.llm.apiKey || (config.llm.vision.api || config.llm.api) === 'lmstudio') && config.llm.visionModel), visionModel: config.llm.visionModel,
      api: config.llm.api, local: config.llm.priceIn === 0 && config.llm.priceOut === 0, concurrency: config.llm.concurrency,
    },
    imageHost: { configured: Boolean(config.imageHost.apiKey), transport: config.vlm.imageTransport },
    ego: { command: config.ego.command, appName: config.ego.appName, disabled: config.ego.disabled },
    echotik: { base: config.echotik.base, region: config.echotik.region, detail: { batch: config.echotik.detail.batch, restMs: config.echotik.detail.restMs, maxDays: config.echotik.detail.maxDays } },
    python: { bin: config.python.bin, skillsDir: config.python.skillsDir },
    fx: config.fx,
    dingtalk: Boolean(config.dingtalkWebhook),
  };
}
