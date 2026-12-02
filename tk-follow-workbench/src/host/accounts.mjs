// 账号：改编自 Frywag/1688-inquiry-agent 的 src/host/accounts.mjs 和 auth.mjs。
// 区别：这里数据团队共享（开发、图片视频、运营要在同一批款上协作），账号只用来登录、
// 记录操作人、绑定各自的 Ego 浏览器配置。第一个注册的是管理员。
import { scryptSync, randomBytes, timingSafeEqual, createHash } from 'node:crypto';

export const SESSION_COOKIE = 'tkf_session';
const OPEN_PATHS = new Set(['/api/health', '/login.html', '/app.css', '/common.js', '/favicon.ico', '/favicon.svg', '/api/auth/status', '/api/auth/login', '/api/auth/register']);

export function hashPassword(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(String(password), salt, 32).toString('hex')}`;
}

export function verifyPassword(password, stored = '') {
  const [kind, saltHex, hashHex] = String(stored).split('$');
  if (kind !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

const sameSecret = (a, b) => timingSafeEqual(createHash('sha256').update(String(a)).digest(), createHash('sha256').update(String(b)).digest());
export const normalizeUsername = (value) => String(value || '').trim().toLowerCase();

export function slugFor(username, taken = () => false) {
  const ascii = normalizeUsername(username).replace(/[^a-z0-9]/g, '').slice(0, 10);
  const base = ascii.length >= 2 ? ascii : `u${randomBytes(2).toString('hex')}`;
  let slug = base;
  for (let n = 2; taken(slug); n += 1) slug = `${base.slice(0, 12 - String(n).length)}${n}`;
  return slug;
}

export function cookieValue(header = '', name) {
  for (const part of String(header).split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) { try { return decodeURIComponent(rest.join('=')); } catch { return rest.join('='); } }
  }
  return '';
}

export const isLoopback = (address = '') => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(String(address || ''));

export const sessionCookie = (token, maxAgeDays = 30) =>
  `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${token ? maxAgeDays * 86_400 : 0}; HttpOnly; SameSite=Lax`;

export function publicUser(user, prefix = 'tkf') {
  if (!user) return null;
  const { id, username, displayName, slug, role, egoProfileId, egoProfileName, createdAt, disabled } = user;
  return { id, username, displayName, slug, role, egoProfileId, egoProfileName, createdAt, disabled, spacePrefix: `${prefix}u-${slug}` };
}

export function createAccounts({ store, inviteCode = '', trustLoopback = true }) {
  const invite = String(inviteCode || '').trim();

  function register({ username, password, displayName = '', inviteCode: presented = '' }) {
    const name = normalizeUsername(username);
    if (!/^[\p{L}\p{N}_.-]{2,24}$/u.test(name)) throw new Error('用户名 2–24 个字，只能用中文、字母、数字和 _ . -');
    if (String(password || '').length < 6) throw new Error('密码至少 6 位');
    if (invite && !sameSecret(String(presented || '').trim(), invite)) throw new Error('邀请码不对。邀请码就是 Mac 主机 .env 里的 ACCESS_TOKEN，找管理员要');
    if (store.getUserByUsername(name)) throw new Error('这个用户名已经有人用了');
    const first = store.countUsers() === 0;
    const user = store.createUser({
      username: name,
      displayName: String(displayName || '').trim().slice(0, 24) || name,
      slug: slugFor(name, (slug) => Boolean(store.getUserBySlug(slug))),
      passwordHash: hashPassword(password),
      role: first ? 'admin' : 'member',
    });
    store.event('USER_REGISTERED', `${user.displayName} 注册${first ? '（管理员）' : ''}`, { actor: user.username });
    return { user, first };
  }

  function login({ username, password }) {
    const user = store.getUserByUsername(normalizeUsername(username));
    if (!user || !verifyPassword(password, store.userPasswordHash(user.id))) throw new Error('用户名或密码不对');
    if (user.disabled) throw new Error('这个账号已停用，请找管理员');
    return { user, token: store.createSession(user.id) };
  }

  function changePassword(userId, { oldPassword, newPassword }) {
    if (!verifyPassword(oldPassword, store.userPasswordHash(userId))) throw new Error('原密码不对');
    if (String(newPassword || '').length < 6) throw new Error('新密码至少 6 位');
    return store.updateUser(userId, { passwordHash: hashPassword(newPassword) });
  }

  function resetPassword(userId, newPassword) {
    if (String(newPassword || '').length < 6) throw new Error('新密码至少 6 位');
    return store.updateUser(userId, { passwordHash: hashPassword(newPassword) });
  }

  /**
   * 请求检查。没有任何账号时：不设 ACCESS_TOKEN 谁都能进，页面会引导注册第一个账号。
   * 有账号以后：每个页面都要登录；主机本机调 /api/* 不用登录（健康检查、诊断脚本）。
   */
  function check({ pathname, headers = {}, remoteAddress = '' }) {
    const user = store.sessionUser(cookieValue(headers.cookie, SESSION_COOKIE));
    if (user) return { ok: true, user };
    if (OPEN_PATHS.has(pathname)) return { ok: true, user: null };
    if (store.countUsers() === 0) return { ok: true, user: null, setup: true };
    if (trustLoopback && isLoopback(remoteAddress) && pathname.startsWith('/api/')) return { ok: true, user: null, loopback: true };
    return { ok: false, reason: 'LOGIN_REQUIRED' };
  }

  return {
    get enabled() { return store.countUsers() > 0; },
    inviteRequired: Boolean(invite),
    register, login, changePassword, resetPassword, check,
    logout: (token) => store.deleteSession(token),
  };
}
