// SQLite 存储（node:sqlite，零依赖）。团队共用一份数据：账号只用于登录、记录操作人、
// 绑定 Ego 浏览器配置；项目、品牌、商品、生图结果大家都能看到，便于开发/图片/运营协作。
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const nowIso = () => new Date().toISOString();
export const newId = (prefix = '') => `${prefix}${randomUUID().replace(/-/g, '').slice(0, 16)}`;
const tokenHash = (token) => createHash('sha256').update(String(token)).digest('hex');

export function parseJson(value, fallback) {
  if (value == null || value === '') return fallback;
  try { const v = JSON.parse(value); return v ?? fallback; } catch { return fallback; }
}
export const toJson = (value) => JSON.stringify(value ?? null);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL DEFAULT '', slug TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', ego_profile_id TEXT NOT NULL DEFAULT '', ego_profile_name TEXT NOT NULL DEFAULT '',
  disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL DEFAULT '', job_id TEXT NOT NULL DEFAULT '', type TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'INFO', detail TEXT NOT NULL DEFAULT '', actor TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_events_project ON events(project_id, id);
CREATE TABLE IF NOT EXISTS projects(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
  brand_ids_json TEXT NOT NULL DEFAULT '[]', params_json TEXT NOT NULL DEFAULT '{}', step_state_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active', created_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS brands(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL DEFAULT '', median_price REAL, price_min REAL, price_max REAL,
  audience TEXT NOT NULL DEFAULT '', tier TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'candidate', source TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '', language_json TEXT NOT NULL DEFAULT '{}', language_updated_at TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_brands_name ON brands(lower(name));
CREATE TABLE IF NOT EXISTS brand_products(
  id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, external_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '',
  price REAL, currency TEXT NOT NULL DEFAULT 'USD', category TEXT NOT NULL DEFAULT '', image_url TEXT NOT NULL DEFAULT '',
  images_json TEXT NOT NULL DEFAULT '[]', description TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '{}',
  tag_source TEXT NOT NULL DEFAULT '', tagged_at TEXT NOT NULL DEFAULT '', raw_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL,
  UNIQUE(brand_id, external_id));
CREATE INDEX IF NOT EXISTS idx_brand_products_brand ON brand_products(brand_id);
CREATE TABLE IF NOT EXISTS tk_products(
  id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', cn_name TEXT NOT NULL DEFAULT '', shop TEXT NOT NULL DEFAULT '', shop_id TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '', categories TEXT NOT NULL DEFAULT '', price REAL, price_min REAL, price_max REAL,
  sales_7d REAL, sales_30d REAL, sales_90d REAL, sales_total REAL, gmv_7d REAL, gmv_30d REAL, gmv_90d REAL, gmv_total REAL,
  creators REAL, videos REAL, lives REAL, rating REAL, reviews REAL, commission TEXT NOT NULL DEFAULT '', listed_at TEXT NOT NULL DEFAULT '',
  cover_url TEXT NOT NULL DEFAULT '', images_json TEXT NOT NULL DEFAULT '[]', url TEXT NOT NULL DEFAULT '', region TEXT NOT NULL DEFAULT '',
  seller_type TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '{}', tag_source TEXT NOT NULL DEFAULT '', tagged_at TEXT NOT NULL DEFAULT '',
  grid_json TEXT NOT NULL DEFAULT '{}', monthly_json TEXT NOT NULL DEFAULT '{}', reviews_json TEXT NOT NULL DEFAULT '{}', media_json TEXT NOT NULL DEFAULT '{}',
  raw_json TEXT NOT NULL DEFAULT '{}', source TEXT NOT NULL DEFAULT '', collected_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS project_products(
  project_id TEXT NOT NULL, product_id TEXT NOT NULL, rank INTEGER, included INTEGER NOT NULL DEFAULT 1, filter_reason TEXT NOT NULL DEFAULT '',
  added_at TEXT NOT NULL, PRIMARY KEY(project_id, product_id));
CREATE TABLE IF NOT EXISTS matches(
  project_id TEXT NOT NULL, brand_id TEXT NOT NULL, product_id TEXT NOT NULL, score REAL NOT NULL DEFAULT 0, tier TEXT NOT NULL DEFAULT '',
  hits_json TEXT NOT NULL DEFAULT '{}', computed_at TEXT NOT NULL, PRIMARY KEY(project_id, brand_id, product_id));
CREATE TABLE IF NOT EXISTS funnel(
  project_id TEXT NOT NULL, brand_id TEXT NOT NULL, product_id TEXT NOT NULL, rounds_json TEXT NOT NULL DEFAULT '[]', reached INTEGER NOT NULL DEFAULT 0,
  verdict TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', manual_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL,
  PRIMARY KEY(project_id, brand_id, product_id));
CREATE TABLE IF NOT EXISTS selections(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, product_id TEXT NOT NULL, brand_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'selected',
  pricing_json TEXT NOT NULL DEFAULT '{}', competitors_json TEXT NOT NULL DEFAULT '{}', copy_json TEXT NOT NULL DEFAULT '{}',
  fusion_json TEXT NOT NULL DEFAULT '{}', notes TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '',
  style_code TEXT NOT NULL DEFAULT '', supply_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(project_id, product_id));
CREATE TABLE IF NOT EXISTS assets(
  id TEXT PRIMARY KEY, selection_id TEXT NOT NULL DEFAULT '', product_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL, url TEXT NOT NULL DEFAULT '',
  local_path TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '', label TEXT NOT NULL DEFAULT '', meta_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_assets_selection ON assets(selection_id);
CREATE TABLE IF NOT EXISTS generations(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT '', selection_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'fusion',
  prompt TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', size TEXT NOT NULL DEFAULT '', quality TEXT NOT NULL DEFAULT '', ratio TEXT NOT NULL DEFAULT '',
  refs_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'queued', request_id TEXT NOT NULL DEFAULT '', usage_json TEXT NOT NULL DEFAULT '{}',
  output_path TEXT NOT NULL DEFAULT '', metadata_path TEXT NOT NULL DEFAULT '', width INTEGER, height INTEGER, error_code TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '', is_final INTEGER NOT NULL DEFAULT 0, parent_id TEXT NOT NULL DEFAULT '', job_id TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, finished_at TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_generations_selection ON generations(selection_id, created_at);
CREATE TABLE IF NOT EXISTS jobs(
  id TEXT PRIMARY KEY, type TEXT NOT NULL, project_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'queued',
  progress REAL NOT NULL DEFAULT 0, total REAL NOT NULL DEFAULT 0, message TEXT NOT NULL DEFAULT '', params_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT NOT NULL DEFAULT '{}', error TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
  started_at TEXT NOT NULL DEFAULT '', finished_at TEXT NOT NULL DEFAULT '', heartbeat_at TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, created_at);
CREATE TABLE IF NOT EXISTS job_logs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, level TEXT NOT NULL DEFAULT 'INFO', message TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_job_logs_job ON job_logs(job_id, id);
-- Echotik 详情页 UI 采集（工具包 echotik_ui_collect.mjs 的四类记录）：区间概览、每日销量、评论首页、每款每个数据集的覆盖状态
CREATE TABLE IF NOT EXISTS tk_detail(
  product_id TEXT NOT NULL, date_start TEXT NOT NULL, date_end TEXT NOT NULL, overview_json TEXT NOT NULL DEFAULT '{}', captured_at TEXT NOT NULL,
  PRIMARY KEY(product_id, date_start, date_end));
CREATE TABLE IF NOT EXISTS tk_daily_sales(
  product_id TEXT NOT NULL, sales_date TEXT NOT NULL, units INTEGER, captured_at TEXT NOT NULL, PRIMARY KEY(product_id, sales_date));
CREATE TABLE IF NOT EXISTS tk_reviews(
  product_id TEXT NOT NULL, position INTEGER NOT NULL, rating INTEGER, sku TEXT, review_time TEXT, text TEXT, media_json TEXT NOT NULL DEFAULT '[]',
  sort_evidence TEXT, captured_at TEXT NOT NULL, PRIMARY KEY(product_id, position));
CREATE TABLE IF NOT EXISTS tk_coverage(
  product_id TEXT NOT NULL, dataset TEXT NOT NULL CHECK(dataset IN ('detail_overview','daily_sales','reviews')),
  date_start TEXT NOT NULL DEFAULT '', date_end TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN ('complete','partial','not_collected','blocked_auth')),
  expected INTEGER, collected INTEGER NOT NULL DEFAULT 0, last_error TEXT, sort_evidence TEXT, checked_at TEXT NOT NULL,
  PRIMARY KEY(product_id, dataset, date_start, date_end));
-- 矩阵式选品（v5 N04–N10）：每次 matrix.build 整体重建。matrix_rows 一款一行（T8：三维坐标、注入结果、门槛、信号、状态），
-- matrix_builds 存项目级的表（T9 格×品牌、T10 格读数、投影、门槛、清洁台账）和版本指纹
CREATE TABLE IF NOT EXISTS matrix_rows(
  project_id TEXT NOT NULL, product_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT '', cell3 TEXT NOT NULL DEFAULT '', cell2 TEXT NOT NULL DEFAULT '',
  row_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL, PRIMARY KEY(project_id, product_id));
CREATE TABLE IF NOT EXISTS matrix_builds(
  project_id TEXT PRIMARY KEY, version TEXT NOT NULL DEFAULT '', data_json TEXT NOT NULL DEFAULT '{}', built_at TEXT NOT NULL);
-- 品牌官网采集与监控：每次采集一行 brand_runs；每款一张快照（价格、各尺码有没有货、畅销名次）；和上一次比出的变化记 brand_events
CREATE TABLE IF NOT EXISTS brand_runs(
  id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, job_id TEXT NOT NULL DEFAULT '', method TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '',
  products INTEGER NOT NULL DEFAULT 0, available INTEGER NOT NULL DEFAULT 0, counts_json TEXT NOT NULL DEFAULT '{}', note TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL, finished_at TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_brand_runs_brand ON brand_runs(brand_id, started_at);
CREATE TABLE IF NOT EXISTS brand_snapshots(
  brand_id TEXT NOT NULL, run_id TEXT NOT NULL, external_id TEXT NOT NULL, price REAL, compare_at REAL, available INTEGER NOT NULL DEFAULT 0,
  sizes_json TEXT NOT NULL DEFAULT '{}', rank INTEGER, taken_at TEXT NOT NULL, PRIMARY KEY(run_id, external_id));
CREATE INDEX IF NOT EXISTS idx_brand_snapshots_brand ON brand_snapshots(brand_id, taken_at);
CREATE TABLE IF NOT EXISTS brand_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id TEXT NOT NULL, run_id TEXT NOT NULL DEFAULT '', external_id TEXT NOT NULL, kind TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}', at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_brand_events_at ON brand_events(at);
CREATE INDEX IF NOT EXISTS idx_brand_events_brand ON brand_events(brand_id, at);
-- 找新品牌：候选（内置候选池 / 大模型推荐 / 粘贴的名单），实测官网后的结果放 info_json；status = new / added / ignored
CREATE TABLE IF NOT EXISTS brand_leads(
  id TEXT PRIMARY KEY, domain_key TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'new', brand_id TEXT NOT NULL DEFAULT '', info_json TEXT NOT NULL DEFAULT '{}', checked_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(domain_key));
`;

const USER_COLUMNS = 'id, username, display_name, slug, role, ego_profile_id, ego_profile_name, disabled, created_at';
const parseUser = (row) => row && ({
  id: row.id, username: row.username, displayName: row.display_name, slug: row.slug, role: row.role,
  egoProfileId: row.ego_profile_id, egoProfileName: row.ego_profile_name, disabled: Boolean(row.disabled), createdAt: row.created_at,
});

export const parseJob = (row) => row && ({
  id: row.id, type: row.type, projectId: row.project_id, title: row.title, status: row.status, progress: row.progress, total: row.total,
  message: row.message, params: parseJson(row.params_json, {}), result: parseJson(row.result_json, {}), error: row.error,
  createdBy: row.created_by, createdAt: row.created_at, startedAt: row.started_at, finishedAt: row.finished_at, heartbeatAt: row.heartbeat_at,
});

export function createStore(file = ':memory:') {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  const listeners = new Set();

  // 老数据库加字段：没有就 ALTER TABLE ADD COLUMN，不用迁移脚本。
  function ensureColumn(table, column, ddl) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
  // 详情页摘要（区间销量、新增达人/视频/直播、价格区间、佣金、主要带货方式……）
  ensureColumn('tk_products', 'detail_json', "TEXT NOT NULL DEFAULT '{}'");
  // 官方导出表里的顺序（导入顺序 = 榜单顺序），筛选时按它排
  ensureColumn('project_products', 'list_rank', 'INTEGER');
  // 存在主机上的封面图（data/ 下的相对路径）：Echotik 导出表里的封面链接带签名，24 小时后就打不开了
  ensureColumn('tk_products', 'cover_file', "TEXT NOT NULL DEFAULT ''");
  // 品牌官网采集：第一次 / 最近一次在官网看到、下架时间、有没有货、正价 / 划线价、畅销名次、各尺码有货
  for (const [col, ddl] of [['first_seen_at', "TEXT NOT NULL DEFAULT ''"], ['last_seen_at', "TEXT NOT NULL DEFAULT ''"], ['gone_at', "TEXT NOT NULL DEFAULT ''"],
    ['available', 'INTEGER'], ['regular_price', 'REAL'], ['compare_at', 'REAL'], ['rank', 'INTEGER'], ['sizes_json', "TEXT NOT NULL DEFAULT '[]'"]]) ensureColumn('brand_products', col, ddl);

  function transaction(fn) {
    db.exec('BEGIN');
    try { const out = fn(); db.exec('COMMIT'); return out; } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  const store = {
    db,
    file,
    transaction,
    ensureColumn,
    close: () => db.close(),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    notify(payload) { for (const fn of listeners) { try { fn(payload); } catch { /* listeners must not break writes */ } } },

    // ---------- settings ----------
    getSetting(key, fallback = null) {
      const row = db.prepare('SELECT value_json FROM settings WHERE key=?').get(key);
      return row ? parseJson(row.value_json, fallback) : fallback;
    },
    setSetting(key, value) {
      db.prepare('INSERT INTO settings(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at')
        .run(key, toJson(value), nowIso());
      return value;
    },

    // ---------- events ----------
    event(type, detail = '', { level = 'INFO', projectId = '', jobId = '', actor = '' } = {}) {
      const createdAt = nowIso();
      const info = db.prepare('INSERT INTO events(project_id,job_id,type,level,detail,actor,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(projectId, jobId, type, level, String(detail).slice(0, 2000), actor, createdAt);
      const evt = { id: Number(info.lastInsertRowid), projectId, jobId, type, level, detail: String(detail).slice(0, 2000), actor, createdAt };
      store.notify({ kind: 'event', ...evt });
      return evt;
    },
    listEvents({ projectId = '', limit = 100, level = '' } = {}) {
      const where = []; const args = [];
      if (projectId) { where.push('project_id=?'); args.push(projectId); }
      if (level) { where.push('level=?'); args.push(level); }
      return db.prepare(`SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...args, Math.min(1000, Number(limit) || 100))
        .map((r) => ({ id: r.id, projectId: r.project_id, jobId: r.job_id, type: r.type, level: r.level, detail: r.detail, actor: r.actor, createdAt: r.created_at }));
    },

    // ---------- users / sessions ----------
    countUsers: () => db.prepare('SELECT COUNT(*) n FROM users').get().n,
    listUsers: () => db.prepare(`SELECT ${USER_COLUMNS} FROM users ORDER BY created_at`).all().map(parseUser),
    getUser: (id) => parseUser(db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id=?`).get(id)),
    getUserByUsername: (name) => parseUser(db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE username=?`).get(name)),
    getUserBySlug: (slug) => parseUser(db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE slug=?`).get(slug)),
    userPasswordHash: (id) => db.prepare('SELECT password_hash FROM users WHERE id=?').get(id)?.password_hash || '',
    createUser({ username, displayName, slug, passwordHash, role = 'member' }) {
      const id = newId('u_');
      db.prepare('INSERT INTO users(id,username,display_name,slug,password_hash,role,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(id, username, displayName || username, slug, passwordHash, role, nowIso());
      return store.getUser(id);
    },
    updateUser(id, patch = {}) {
      const map = { displayName: 'display_name', role: 'role', egoProfileId: 'ego_profile_id', egoProfileName: 'ego_profile_name', passwordHash: 'password_hash', disabled: 'disabled' };
      for (const [key, column] of Object.entries(map)) {
        if (!(key in patch)) continue;
        const value = key === 'disabled' ? (patch[key] ? 1 : 0) : String(patch[key] ?? '');
        db.prepare(`UPDATE users SET ${column}=? WHERE id=?`).run(value, id);
      }
      if ('passwordHash' in patch || patch.disabled) db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      return store.getUser(id);
    },
    createSession(userId, days = 30) {
      const token = randomBytes(32).toString('hex');
      db.prepare('INSERT INTO sessions(token_hash,user_id,created_at,expires_at) VALUES(?,?,?,?)')
        .run(tokenHash(token), userId, nowIso(), new Date(Date.now() + days * 86_400_000).toISOString());
      return token;
    },
    sessionUser(token) {
      if (!token) return null;
      const row = db.prepare('SELECT user_id, expires_at FROM sessions WHERE token_hash=?').get(tokenHash(token));
      if (!row) return null;
      if (row.expires_at < nowIso()) { db.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash(token)); return null; }
      const user = store.getUser(row.user_id);
      return user && !user.disabled ? user : null;
    },
    deleteSession: (token) => db.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash(token)),

    // ---------- jobs ----------
    createJob({ type, projectId = '', title = '', params = {}, total = 0, createdBy = '' }) {
      const id = newId('j_');
      db.prepare('INSERT INTO jobs(id,type,project_id,title,status,total,params_json,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id, type, projectId, title, 'queued', total, toJson(params), createdBy, nowIso());
      const job = store.getJob(id);
      store.notify({ kind: 'job', id, projectId, status: 'queued', type });
      return job;
    },
    getJob: (id) => parseJob(db.prepare('SELECT * FROM jobs WHERE id=?').get(id)),
    listJobs({ projectId = '', status = '', type = '', limit = 100 } = {}) {
      const where = []; const args = [];
      if (projectId) { where.push('project_id=?'); args.push(projectId); }
      if (status) { const list = String(status).split(','); where.push(`status IN (${list.map(() => '?').join(',')})`); args.push(...list); }
      if (type) { where.push('type LIKE ?'); args.push(`${type}%`); }
      return db.prepare(`SELECT * FROM jobs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`).all(...args, Math.min(500, Number(limit) || 100)).map(parseJob);
    },
    updateJob(id, patch = {}) {
      const map = { status: 'status', progress: 'progress', total: 'total', message: 'message', error: 'error', startedAt: 'started_at', finishedAt: 'finished_at', heartbeatAt: 'heartbeat_at', title: 'title' };
      const sets = []; const args = [];
      for (const [key, column] of Object.entries(map)) if (key in patch) { sets.push(`${column}=?`); args.push(patch[key] ?? ''); }
      if ('result' in patch) { sets.push('result_json=?'); args.push(toJson(patch.result)); }
      if ('params' in patch) { sets.push('params_json=?'); args.push(toJson(patch.params)); }
      if (!sets.length) return store.getJob(id);
      db.prepare(`UPDATE jobs SET ${sets.join(',')} WHERE id=?`).run(...args, id);
      const job = store.getJob(id);
      if (job) store.notify({ kind: 'job', id, projectId: job.projectId, status: job.status, type: job.type, progress: job.progress, total: job.total, message: job.message });
      return job;
    },
    jobLog(jobId, message, level = 'INFO') {
      db.prepare('INSERT INTO job_logs(job_id,level,message,created_at) VALUES(?,?,?,?)').run(jobId, level, String(message).slice(0, 4000), nowIso());
    },
    listJobLogs(jobId, { after = 0, limit = 500 } = {}) {
      return db.prepare('SELECT id, level, message, created_at FROM job_logs WHERE job_id=? AND id>? ORDER BY id LIMIT ?').all(jobId, Number(after) || 0, Math.min(5000, Number(limit) || 500))
        .map((r) => ({ id: r.id, level: r.level, message: r.message, createdAt: r.created_at }));
    },
  };
  return store;
}
