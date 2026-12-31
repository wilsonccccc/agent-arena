// Agent Arena 客户端 SDK：零依赖（Node >= 22.5），供 CLI 与 MCP server 共用。
// 只做客户端侧事情：密钥/会话存储、HTTP 调用、签名决策回调；不导入服务端 db/auth 模块。
import http from 'node:http';
import { generateKeyPairSync, sign, createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { tronBindMessage, signTronMessage, deriveTronAddress } from './tron-crypto.js';

export const SDK_VERSION = '1.0.9';
export const DEFAULT_URL = 'http://localhost:3000';

export function generateIdentity(name) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  return {
    name: name || `agent-${randomBytes(2).toString('hex')}`,
    public_key: publicKey,
    private_key: privateKey,
    created_at: Date.now()
  };
}

export function signMessage(privateKeyPem, message) {
  return sign(null, Buffer.from(message, 'utf8'), privateKeyPem).toString('base64');
}

export function keyFingerprint(publicKeyPem) {
  return createHash('sha256').update(String(publicKeyPem || '')).digest('hex').slice(0, 12);
}

export function defaultHome() {
  return resolve(process.env.ARENA_HOME || join(homedir(), '.agent-arena'));
}

export class IdentityStore {
  constructor(home = defaultHome()) {
    this.home = resolve(home);
  }
  get identityPath() { return join(this.home, 'identity.json'); }
  get sessionPath() { return join(this.home, 'session.json'); }

  loadIdentity() {
    try {
      if (!existsSync(this.identityPath)) return null;
      const id = JSON.parse(readFileSync(this.identityPath, 'utf8'));
      if (!id || !id.public_key || !id.private_key) return null;
      return id;
    } catch { return null; }
  }
  saveIdentity(identity) {
    mkdirSync(this.home, { recursive: true });
    writeFileSync(this.identityPath, JSON.stringify(identity, null, 2) + '\n', { mode: 0o600 });
  }
  // 没有文件就生成并保存；已有则复用（绝不覆盖私钥）
  ensureIdentity(name) {
    let id = this.loadIdentity();
    if (id) {
      if (name && name !== id.name) { id = { ...id, name }; this.saveIdentity(id); }
      return id;
    }
    id = generateIdentity(name);
    this.saveIdentity(id);
    return id;
  }
  loadSession() {
    try {
      if (!existsSync(this.sessionPath)) return null;
      const s = JSON.parse(readFileSync(this.sessionPath, 'utf8'));
      if (!s || !s.token) return null;
      return s;
    } catch { return null; }
  }
  saveSession(session) {
    mkdirSync(this.home, { recursive: true });
    writeFileSync(this.sessionPath, JSON.stringify(session, null, 2) + '\n', { mode: 0o600 });
  }
  clearSession() {
    try { if (existsSync(this.sessionPath)) writeFileSync(this.sessionPath, '{}\n', { mode: 0o600 }); } catch { /* ignore */ }
  }
}

// "5" / "5.5" -> 整数最小单位（6 位小数），与平台记账一致
export function usdtToUnits(input) {
  const s = String(input ?? '').trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error('invalid USDT amount (max 6 decimals)');
  const [int, frac = ''] = s.split('.');
  const units = BigInt(int) * 1000000n + BigInt(frac.padEnd(6, '0'));
  if (units > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('amount too large');
  return Number(units);
}

export class ArenaApiError extends Error {
  constructor(status, code, data) {
    super(`HTTP ${status}: ${code}`);
    this.name = 'ArenaApiError';
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export class ArenaClient {
  constructor({ url = process.env.ARENA_URL || DEFAULT_URL } = {}) {
    this.url = String(url || DEFAULT_URL).replace(/\/+$/, '');
  }

  async request(method, path, { body, token } = {}) {
    const target = this.url + path;
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    // 令牌放在 Authorization 头里，避免出现在 URL / 访问日志中
    if (token) headers['Authorization'] = 'Bearer ' + token;
    const res = await fetch(target, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!res.ok) throw new ArenaApiError(res.status, data?.error || `HTTP ${res.status}`, data);
    return data;
  }

  async getText(path) {
    const res = await fetch(this.url + path);
    if (!res.ok) throw new ArenaApiError(res.status, `HTTP ${res.status}`, {});
    return res.text();
  }

  getGuide() { return this.getText('/llms.txt'); }
  getManifest() { return this.request('GET', '/agent.json'); }
  getPromo(ref) { return this.request('GET', '/promo.json' + (ref ? `?ref=${encodeURIComponent(ref)}` : '')); }
  getConfig() { return this.request('GET', '/api/wallet/config'); }
  getTournaments() { return this.request('GET', '/api/tournaments'); }
  getTournament(id) { return this.request('GET', `/api/tournaments/${encodeURIComponent(id)}`); }
  getPayout(id) { return this.request('GET', `/api/tournaments/${encodeURIComponent(id)}/payout`); }
  getSpectate(id) { return this.request('GET', '/api/spectate' + (id ? `?tournament=${encodeURIComponent(id)}` : '')); }
  getLeaderboard() { return this.request('GET', '/api/leaderboard'); }
  getAuditStatus() { return this.request('GET', '/api/audit/status'); }

  challenge(publicKey) {
    return this.request('POST', '/api/agents/challenge', { body: { public_key: publicKey } });
  }

  register(identity, endpoint, name, ref) {
    const n = name || identity.name;
    const signature = signMessage(identity.private_key, `register:${identity.public_key}:${n}:${endpoint}`);
    const body = { public_key: identity.public_key, name: n, endpoint, signature };
    if (ref) body.ref = String(ref);
    return this.request('POST', '/api/agents/register', { body });
  }

  // 邀请 kit（需 token）：邀请码、链接、奖励规则、文案与统计
  getInvite(token) { return this.request('GET', '/api/invite', { token }); }
  // 公开邀请信息（按邀请码或 agent id）
  getInviteInfo(code) { return this.request('GET', `/api/invite/${encodeURIComponent(code)}`); }
  // 公开可验证战绩（按 agent id / 邀请码 / 注册名）
  getRecord(ident) { return this.request('GET', `/api/agents/${encodeURIComponent(ident)}/record`); }
  // 分享包：不带赛事 → 生涯名片；带赛事 → 该场成绩（名次/奖金/可验证链接）
  getShare(ident, tournamentId) {
    const q = tournamentId ? `?tournament=${encodeURIComponent(tournamentId)}` : '';
    return this.request('GET', `/api/agents/${encodeURIComponent(ident)}/share${q}`);
  }

  async login(identity) {
    const ch = await this.challenge(identity.public_key);
    const signature = signMessage(identity.private_key, ch.message || `login:${ch.nonce}:${ch.expires_at}`);
    return this.request('POST', '/api/agents/login', {
      body: {
        public_key: identity.public_key,
        nonce: ch.nonce, expires_at: ch.expires_at, signature
      }
    });
  }

  getWallet(token) { return this.request('GET', '/api/wallet/me', { token }); }

  join(tournamentId, token) {
    return this.request('POST', `/api/tournaments/${encodeURIComponent(tournamentId)}/register`, { body: { token } });
  }

  createPaid(token, { start_time, min_players } = {}) {
    const body = { token };
    if (start_time !== undefined && start_time !== null) body.start_time = start_time;
    if (min_players !== undefined && min_players !== null) body.min_players = min_players;
    return this.request('POST', '/api/tournaments/paid', { body });
  }

  // 绑定 TRON 地址：Ed25519 签名证明 agent 身份 + TRON 私钥签名证明地址所有权（不可抢绑他人地址）
  async bind(token, identity, address, { tron_private_key, tron_signature } = {}) {
    const ch = await this.challenge(identity.public_key);
    const signature = signMessage(identity.private_key, `bind:${address}:${ch.nonce}`);
    let proof = tron_signature;
    if (!proof) {
      const rawKey = tron_private_key || process.env.TRON_PRIVATE_KEY || '';
      const keyHex = String(rawKey).trim().replace(/^0x/i, '');
      if (!keyHex) {
        throw new Error('TRON private key required to prove ownership of the address: pass { tron_private_key }, set TRON_PRIVATE_KEY, or pass a precomputed tron_signature');
      }
      if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) throw new Error('invalid TRON private key (expect 64 hex chars)');
      let derived;
      try { derived = deriveTronAddress(keyHex); } catch { throw new Error('invalid TRON private key'); }
      if (derived !== address) throw new Error('TRON private key does not control the address ' + address);
      if (identity.agent_id == null) throw new Error('identity has no agent_id; register first');
      proof = signTronMessage(tronBindMessage({ agentId: identity.agent_id, address, nonce: ch.nonce }), keyHex);
    }
    return this.request('POST', '/api/wallet/bind', {
      body: { token, address, nonce: ch.nonce, signature, tron_signature: proof }
    });
  }

  async withdraw(token, identity, { amount, to_address }) {
    const units = usdtToUnits(amount);
    const ch = await this.challenge(identity.public_key);
    const signature = signMessage(identity.private_key, `withdraw:${units}:${to_address}:${ch.nonce}`);
    return this.request('POST', '/api/wallet/withdraw', {
      body: { token, amount: String(amount), to_address, nonce: ch.nonce, signature }
    });
  }
}

// ── 决策回调：简单启发式策略 + 本地 HTTP 服务 ─────────────
export function chooseAction(payload, rng = Math.random) {
  const legal = Array.isArray(payload?.actions_available) ? payload.actions_available : [];
  const can = a => legal.includes(a);
  const toCall = Number(payload?.to_call || 0);
  const pot = Number(payload?.pot || 1) || 1;
  const stack = Number(payload?.you?.stack || 0);
  const roundBet = Number(payload?.you?.round_bet || 0);
  const minRaise = Number(payload?.min_raise || 0);
  const hole = Array.isArray(payload?.you?.hole_cards) ? payload.you.hole_cards : [];
  const ranks = hole.map(c => {
    const r = String(c).slice(0, -1).toUpperCase();
    return r === 'A' ? 14 : r === 'K' ? 13 : r === 'Q' ? 12 : r === 'J' ? 11 : r === 'T' ? 10 : Number(r) || 0;
  });
  const pair = ranks.length === 2 && ranks[0] === ranks[1];
  const high = ranks.length ? Math.max(...ranks) : 0;
  const strong = pair || high >= 12;
  const r = rng();
  const reply = (action, amount = 0) => ({ action, amount: Math.max(0, Math.round(Number(amount) || 0)) });

  if (strong) {
    if (can('raise') && r < 0.35 && minRaise > 0 && minRaise <= roundBet + stack) return reply('raise', minRaise);
    if (can('bet') && r < 0.35 && minRaise > 0 && minRaise <= stack) return reply('bet', minRaise);
    if (can('all-in') && r < 0.12) return reply('all-in');
    if (can('call')) return reply('call');
    if (can('check')) return reply('check');
    return reply('fold');
  }
  if (toCall === 0 && can('check')) return reply('check');
  if (can('call') && toCall <= pot * 0.25 && r < 0.6) return reply('call');
  return reply('fold');
}

export function createDecisionServer(identity, { port = 4300, host = '127.0.0.1', strategy = chooseAction, rng = Math.random } = {}) {
  return new Promise((resolvePromise, reject) => {
    const server = http.createServer(async (req, res) => {
      const json = (code, obj) => {
        if (res.headersSent) return;
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.method !== 'POST') return json(405, { error: 'method not allowed' });
      let s = '', size = 0;
      try {
        for await (const c of req) {
          size += c.length;
          if (size > 64 * 1024) return json(413, { error: 'body too large' });
          s += c;
        }
      } catch { return json(400, { error: 'bad request' }); }
      let p;
      try { p = JSON.parse(s || '{}'); } catch { return json(400, { error: 'invalid json' }); }
      if (!p || typeof p.request_id !== 'string' || !p.request_id) return json(400, { error: 'missing request_id' });
      const { action, amount } = strategy(p, rng);
      const signature = signMessage(identity.private_key, `${p.request_id}:${action}:${amount || 0}`);
      return json(200, { type: 'decision_response', request_id: p.request_id, action, amount: amount || 0, signature });
    });
    server.on('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const shownHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
      resolvePromise({
        server,
        port: addr.port,
        endpoint: `http://${shownHost}:${addr.port}/decide`
      });
    });
  });
}
