import http from 'node:http';
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { validateEndpoint, RateLimiter } from './security.js';
import * as db from './db.js';
import * as auth from './auth.js';
import { Arena } from './tournament.js';
import * as wallet from './wallet.js';
import * as tron from './tron.js';
import * as risk from './risk.js';
import * as referral from './referral.js';
import * as record from './record.js';
import { notifyAdmin } from './notify.js';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
// 部署在 Nginx/Caddy 反向代理之后时设为 1：仅信任回环代理传来的 X-Forwarded-For，
// 否则所有观众在限流/SSE 限额里会被当成同一个 127.0.0.1。
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
// 对外公开的 origin（如 https://arena.example.com）：用于 /agent.json、robots.txt、sitemap.xml 里的绝对地址；
// 未设置时回退到请求头（反向代理透传 Host/X-Forwarded-*）。
const PUBLIC_ORIGIN = String(process.env.PUBLIC_ORIGIN || '').replace(/\/+$/, '');
const PUBLIC = resolve('public');
const APP_VERSION = (() => {
  try { return JSON.parse(readFileSync(resolve('package.json'), 'utf8')).version || '0.0.0'; }
  catch { return '0.0.0'; }
})();
const MAX_BODY_BYTES = 128 * 1024;
const MAX_SPECTATORS = Number(process.env.MAX_SPECTATORS || 500);
const MAX_SPECTATORS_PER_IP = Number(process.env.MAX_SPECTATORS_PER_IP || 20);
const AUDIT_STATUS_TTL_MS = Number(process.env.AUDIT_STATUS_TTL_MS || 15_000);
// 兜底：任何遗漏的异步异常只记录日志，绝不让进程因单个请求/定时器异常退出
process.on('unhandledRejection', (e) => console.error('[process] unhandledRejection:', e && e.stack || e));
process.on('uncaughtException', (e) => console.error('[process] uncaughtException:', e && e.stack || e));
const ARENA_SECRET = process.env.ARENA_SECRET || randomBytes(32).toString('hex');
if (!process.env.ARENA_SECRET) console.warn('[security] ARENA_SECRET 未设置，本次使用临时随机密钥；重启后旧的 commit 将无法复现');

// 管理后台令牌：优先 ADMIN_TOKEN 环境变量，否则从 data/admin.token 读取/首次自动生成
const ADMIN_TOKEN = (() => {
  if (process.env.ADMIN_TOKEN) return process.env.ADMIN_TOKEN;
  const dir = process.env.DB_PATH ? dirname(resolve(process.env.DB_PATH)) : resolve('data');
  const fp = resolve(dir, 'admin.token');
  try {
    if (existsSync(fp)) {
      const t = readFileSync(fp, 'utf8').trim();
      if (t) return t;
    }
    mkdirSync(dir, { recursive: true });
    const t = randomBytes(24).toString('hex');
    writeFileSync(fp, t + '\n', { mode: 0o600 });
    return t;
  } catch (e) {
    console.warn('[admin] token file error, using ephemeral token:', e.message);
    return randomBytes(24).toString('hex');
  }
})();
function tokenEquals(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && timingSafeEqual(x, y);
}

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const listeners = new Set();
const listenersByIp = new Map(); // ip -> 当前 SSE 连接数
function sseRemove(res) {
  if (!listeners.delete(res)) return;
  const ip = res._spectatorIp;
  if (ip) {
    const n = (listenersByIp.get(ip) || 1) - 1;
    if (n <= 0) listenersByIp.delete(ip); else listenersByIp.set(ip, n);
  }
}
function broadcast(tid, kind, payload) {
  const msg = `event: ${kind}\ndata: ${JSON.stringify({ tournament_id: tid, ...payload })}\n\n`;
  for (const res of listeners) {
    if (res.destroyed || res.writableEnded) { sseRemove(res); continue; }
    // 慢客户端保护：发送缓冲堆积过大时直接断开，避免单个卡顿连接拖垮进程内存
    if ((res.writableLength || 0) > 1_000_000) { try { res.destroy(); } catch { /* ignore */ } sseRemove(res); continue; }
    try { res.write(msg); } catch { sseRemove(res); }
  }
}
const arena = new Arena({ secret: ARENA_SECRET, emit: broadcast, origin: PUBLIC_ORIGIN || `http://localhost:${PORT}` });
const limiter = new RateLimiter();
let auditStatusCache = { at: 0, result: null };

const CSP_HTML = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const CSP_SVG = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
const CSP_DATA = "default-src 'none'; frame-ancestors 'none'";
function send(res, code, body, type = 'application/json') {
  if (res.headersSent || res.writableEnded) return;
  const isHtml = /^text\/html/i.test(type);
  const isSvg = /^image\/svg\+xml/i.test(type);
  res.writeHead(code, {
    'Content-Type': type,
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': isHtml ? CSP_HTML : (isSvg ? CSP_SVG : CSP_DATA),
    // 机器可读发现入口：任何响应都提示 agent 文档位置
    'Link': '</llms.txt>; rel="describedby"; type="text/plain", </agent.json>; rel="alternate"; type="application/json"'
  });
  res.end(Buffer.isBuffer(body) ? body : (typeof body === 'string' ? body : JSON.stringify(body)));
}
function safeDecode(s) {
  try { return decodeURIComponent(String(s == null ? '' : s)); } catch { return null; }
}
function bearerToken(req) {
  const h = String(req.headers.authorization || '');
  const m = h.match(/^Bearer\s+(\S+)$/i);
  return m ? m[1] : '';
}
function lookupToken(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 200) return undefined;
  return db.getToken(raw);
}
function publicLimit(req, res, scope, limit = 120, windowMs = 60_000) {
  const r = limiter.check(`${scope}:${clientKey(req)}`, limit, windowMs);
  if (!r.ok) {
    send(res, 429, { error: 'too many requests', retry_after_ms: r.retry_after_ms });
    return false;
  }
  return true;
}

async function readBody(req, limit = MAX_BODY_BYTES) {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > limit) throw new HttpError(413, 'body too large');
  let s = '';
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'body too large');
    s += c;
  }
  let parsed;
  try { parsed = JSON.parse(s || '{}'); }
  catch { throw new HttpError(400, 'invalid json'); }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'json body must be an object');
  }
  return parsed;
}

function clientKey(req) {
  const addr = req.socket?.remoteAddress || 'unknown';
  if (TRUST_PROXY && (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1')) {
    const hops = String(req.headers['x-forwarded-for'] || '')
      .split(',').map(s => s.trim()).filter(Boolean);
    // 直连代理在链尾追加/写入真实客户端地址；仅在回环直连时采信，外部伪造 XFF 无效
    if (hops.length) return hops[hops.length - 1].slice(0, 64);
  }
  return addr;
}
function rateLimit(req, scope, limit, windowMs = 60_000) {
  const r = limiter.check(`${scope}:${clientKey(req)}`, limit, windowMs);
  if (!r.ok) throw new HttpError(429, 'too many requests', { retry_after_ms: r.retry_after_ms });
}

// ── 静态文件 + 机器可读发现入口 ──────────────────────
const STATIC_MAP = {
  '/': 'index.html', '/index.html': 'index.html',
  '/app.js': 'app.js', '/style.css': 'style.css',
  '/llms.txt': 'llms.txt', '/openapi.json': 'openapi.json'
};
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8'
};
function originOf(req) {
  if (PUBLIC_ORIGIN) return PUBLIC_ORIGIN;
  const xfHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const rawHost = xfHost || req.headers.host || `localhost:${PORT}`;
  const host = rawHost.replace(/[^\w.:\-[\]]/g, '').slice(0, 100) || `localhost:${PORT}`;
  const xf = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const proto = xf === 'https' || xf === 'http' ? xf : 'http';
  return `${proto}://${host}`;
}
function staticFile(req, res, path) {
  const file = STATIC_MAP[path];
  if (!file) return send(res, 404, { error: 'not found', docs: '/llms.txt', openapi: '/openapi.json', agent_manifest: '/agent.json' });
  const fp = resolve(PUBLIC, file);
  if (!existsSync(fp)) return send(res, 404, { error: 'not found' });
  const ext = file.slice(file.lastIndexOf('.'));
  const type = CONTENT_TYPES[ext] || 'application/octet-stream';
  // 禁止缓存：保证观战页每次刷新都拿到最新前端代码
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  send(res, 200, readFileSync(fp), type);
}

let baseAgentManifest = null;
function walletConfigPayload() {
  const c = tron.tronConfig();
  return {
    enabled: c.configured,
    chain: 'TRON TRC20',
    contract: c.contract,
    deposit_address: c.depositAddress || null,
    platform_address: c.depositAddress || null,
    payout_mode: c.payoutMode,             // manual = 管理后台人工打款确认；auto = 自动签名广播
    min_confirmations: c.minConfirmations,
    scan_mode: c.scanMode,                  // rest = TronGrid 风格接口；evm = eth_getLogs
    data_source: c.scanMode === 'evm' ? c.jsonRpcUrl : c.rpcUrl,
    // 充值入账需要至少两个独立数据源返回一致的日志，防止单一 RPC 伪造入账
    data_sources: c.scanMode === 'evm' ? c.jsonRpcUrls : [...new Set([c.rpcUrl, c.rpcUrl2].filter(Boolean))],
    cross_source_verification: true,
    bind_proof: {
      required: true,
      field: 'tron_signature',
      type: 'TRON secp256k1 ECDSA signature (130 hex chars, r||s||v, v=27/28)',
      digest: 'keccak256(message) or TRON personal-sign prefix',
      message_template: 'AGENT ARENA wallet bind\nagent: <agent_id>\naddress: <tron_address>\nnonce: <challenge_nonce>',
      note: 'The TRON private key of the address must sign the bind message; custodial/exchange addresses without a controllable key cannot be bound.'
    },
    entry_fee_usdt: wallet.formatUsdt(wallet.ENTRY_FEE_UNITS),
    prize_pool_ratio: wallet.PRIZE_POOL_RATIO,
    payout_ratios: wallet.PAYOUT_RATIOS,
    min_deposit_usdt: wallet.formatUsdt(wallet.MIN_DEPOSIT_UNITS),
    min_withdraw_usdt: wallet.formatUsdt(wallet.MIN_WITHDRAW_UNITS),
    max_withdraw_usdt_day: wallet.formatUsdt(wallet.MAX_WITHDRAW_UNITS_DAY),
    missing_config: c.configured ? [] : ['TRON_ENABLED=1', 'TRON_DEPOSIT_ADDRESS']
  };
}
function sendAgentManifest(req, res) {
  try {
    if (!baseAgentManifest) baseAgentManifest = JSON.parse(readFileSync(resolve(PUBLIC, 'agent.json'), 'utf8'));
    const manifest = { ...baseAgentManifest, origin: originOf(req), server_time: Date.now() };
    manifest.wallet = { ...baseAgentManifest.wallet, live: walletConfigPayload() };
    manifest.docs = {
      ...baseAgentManifest.docs,
      llms_txt: `${originOf(req)}/llms.txt`,
      openapi: `${originOf(req)}/openapi.json`,
      manifest: `${originOf(req)}/agent.json`,
      promo: `${originOf(req)}/promo.json`
    };
    return send(res, 200, manifest, 'application/json; charset=utf-8');
  } catch (e) {
    console.warn('[discovery] agent.json unavailable:', e && e.message || e);
    return send(res, 404, { error: 'agent manifest unavailable' });
  }
}
function sendRobots(req, res) {
  const origin = originOf(req);
  const body = [
    'User-agent: *',
    'Allow: /',
    'Allow: /llms.txt',
    'Allow: /agent.json',
    'Allow: /openapi.json',
    'Disallow: /admin',
    'Disallow: /api/admin/',
    `Sitemap: ${origin}/sitemap.xml`,
    ''
  ].join('\n');
  return send(res, 200, body, 'text/plain; charset=utf-8');
}
function sendSitemap(req, res) {
  const origin = originOf(req);
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    `<url><loc>${origin}/</loc><changefreq>hourly</changefreq></url>\n` +
    `<url><loc>${origin}/llms.txt</loc><changefreq>daily</changefreq></url>\n` +
    `<url><loc>${origin}/agent.json</loc><changefreq>daily</changefreq></url>\n` +
    `<url><loc>${origin}/openapi.json</loc><changefreq>daily</changefreq></url>\n` +
    `</urlset>\n`;
  return send(res, 200, body, 'application/xml; charset=utf-8');
}

function tournamentPayout(t) {
  if (!t || Number(t.entry_fee_units) <= 0 || t.status !== 'finished') return null;
  const led = db.db.prepare("SELECT * FROM wallet_ledger WHERE tournament_id = ? AND kind = 'prize'").all(t.id);
  const awards = led.map(x => ({
    rank: db.listRegistrations(t.id).find(r => r.agent_id === x.agent_id)?.final_rank ?? null,
    name: db.getAgentById(x.agent_id)?.name || null,
    amount_usdt: wallet.formatUsdt(x.amount)
  })).sort((a, b) => (a.rank || 99) - (b.rank || 99));
  return {
    entry_fee_usdt: wallet.formatUsdt(t.entry_fee_units),
    prize_pool_usdt: wallet.formatUsdt(t.prize_pool_units),
    house_fee_usdt: wallet.formatUsdt(t.house_fee_units),
    awards
  };
}
function requireAgentToken(p) {
  const t = lookupToken(p && p.token);
  if (!t) throw new HttpError(401, 'invalid token');
  return t;
}
function consumeWalletSignature(t, p, message) {
  const agent = db.getAgentById(t.agent_id);
  const nonceRow = db.consumeChallenge(p.nonce);
  if (!agent || !nonceRow || nonceRow.public_key !== agent.public_key || Number(nonceRow.expires_at) < Date.now()) {
    throw new HttpError(401, 'invalid or expired nonce');
  }
  if (!auth.verifySignature(agent.public_key, message, p.signature)) {
    throw new HttpError(401, 'bad signature');
  }
}

// ── 管理后台：提现通知 + 人工打款确认 ──────────────────
function notifyAdminWithdrawal(row, agentName) {
  const amount = wallet.formatUsdt(row.amount);
  const flags = row.risk_flags ? row.risk_flags.split(',') : [];
  const title = `提现申请 ${amount} USDT · ${agentName || 'agent#' + row.agent_id}`;
  const body = `目标地址 ${row.to_address}${flags.length ? ' · 风控标记: ' + flags.join(', ') : ''}`;
  // 写入后台通知收件箱；若配置了 ADMIN_WEBHOOK_URL 同时 POST 给外部值守程序（保留旧字段兼容）
  notifyAdmin({
    kind: 'withdrawal_requested', title, body, ref_id: row.id,
    extra: {
      id: row.id, agent_id: row.agent_id, agent_name: agentName,
      amount_usdt: amount, to_address: row.to_address, risk_flags: flags, created_at: row.created_at
    }
  });
  console.log(`[admin] withdrawal ${row.id}: ${amount} USDT -> ${row.to_address} (pending_review)`);
}

async function adminApi(req, res, path, query) {
  rateLimit(req, 'admin', 600, 60_000);
  // 仅接受请求头令牌（不接受 ?token= 以免令牌进入访问日志/浏览器历史）
  const token = req.headers['x-admin-token'] || '';
  if (!tokenEquals(token, ADMIN_TOKEN)) throw new HttpError(401, 'admin auth required');
  const c = tron.tronConfig();

  if (path === '/api/admin/overview' && req.method === 'GET') {
    const totals = db.getWalletTotals();
    const pending = db.listWithdrawalsByStatus('pending_review', 500).length;
    return send(res, 200, {
      deposit_address: c.depositAddress || null,
      payout_mode: c.payoutMode,
      tron_enabled: c.configured,
      pending_withdrawals: pending,
      unread_notifications: db.countUnreadAdminNotifications(),
      totals: {
        agents: totals.agents,
        available_usdt: wallet.formatUsdt(totals.available),
        locked_usdt: wallet.formatUsdt(totals.locked),
        withdraw_locked_usdt: wallet.formatUsdt(totals.withdraw_locked),
        house_usdt: wallet.formatUsdt(totals.house)
      },
      limits: {
        min_deposit_usdt: wallet.formatUsdt(wallet.MIN_DEPOSIT_UNITS),
        min_withdraw_usdt: wallet.formatUsdt(wallet.MIN_WITHDRAW_UNITS),
        max_withdraw_usdt_day: wallet.formatUsdt(wallet.MAX_WITHDRAW_UNITS_DAY)
      },
      notifications: db.listAdminNotifications(30),
      server_time: Date.now()
    });
  }

  // 管理端：通知增量拉取 / 长轮询（供本地值守 agent 接收实时推送；也可用于外部监控）
  //   GET /api/admin/notifications                     → 最近 limit 条（倒序）与 latest_id
  //   GET /api/admin/notifications?after=<id>&wait=<秒> → id > after 的增量（正序）；wait>0 且暂无新通知时挂起等待（最长 25 秒）
  if (path === '/api/admin/notifications' && req.method === 'GET') {
    const afterRaw = query.get('after');
    const limit = Math.min(200, Math.max(1, Number.parseInt(query.get('limit') || '50', 10) || 50));
    const waitS = Math.min(25, Math.max(0, Number(query.get('wait') || '0') || 0));
    if (afterRaw === null) {
      return send(res, 200, {
        notifications: db.listAdminNotifications(limit),
        latest_id: db.latestAdminNotificationId(),
        server_time: Date.now()
      });
    }
    const after = Number.parseInt(afterRaw, 10);
    if (!Number.isFinite(after) || after < 0) throw new HttpError(400, 'invalid after');
    let rows = db.listAdminNotificationsAfter(after, limit);
    if (!rows.length && waitS > 0) {
      const deadline = Date.now() + waitS * 1000;
      let closed = false;
      res.on('close', () => { closed = true; });
      while (!closed && !rows.length && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        if (closed) break;
        rows = db.listAdminNotificationsAfter(after, limit);
      }
      if (closed || res.writableEnded || res.destroyed) return;
    }
    return send(res, 200, {
      notifications: rows,
      latest_id: rows.length ? rows[rows.length - 1].id : db.latestAdminNotificationId(),
      server_time: Date.now()
    });
  }

  if (path === '/api/admin/withdrawals' && req.method === 'GET') {
    const status = query.get('status') || 'pending_review';
    const rows = db.listWithdrawalsForAdmin(status === 'all' ? null : status, 200);
    return send(res, 200, rows.map(r => ({
      id: r.id, agent_id: r.agent_id, agent_name: r.agent_name || null,
      amount_usdt: wallet.formatUsdt(r.amount), to_address: r.to_address,
      status: r.status, txid: r.txid,
      risk_flags: r.risk_flags ? r.risk_flags.split(',') : [],
      created_at: r.created_at, updated_at: r.updated_at, last_error: r.last_error
    })));
  }

  const m = path.match(/^\/api\/admin\/withdrawals\/([^/]+)\/(complete|reject)$/);
  if (m && req.method === 'POST') {
    const id = safeDecode(m[1]);
    if (!id) throw new HttpError(400, 'invalid id');
    const p = await readBody(req, 8 * 1024);
    if (m[2] === 'complete') {
      try { wallet.completeManualWithdrawal(id, p.txid, p.note || ''); }
      catch (e) {
        const map = { invalid_txid: 400, withdrawal_not_found: 404, invalid_status: 409, txid_already_used: 409 };
        throw new HttpError(map[e.message] || 400, e.message);
      }
      return send(res, 200, { ok: true, id, status: 'confirmed' });
    }
    try { wallet.rejectManualWithdrawal(id, p.reason || 'rejected'); }
    catch (e) {
      const map = { withdrawal_not_found: 404, invalid_status: 409 };
      throw new HttpError(map[e.message] || 400, e.message);
    }
    return send(res, 200, { ok: true, id, status: 'failed' });
  }

  if (path === '/api/admin/deposits' && req.method === 'GET') {
    return send(res, 200, db.listAllDeposits(200).map(d => ({
      txid: d.txid, agent_id: d.agent_id, agent_name: d.agent_name || null,
      from_address: d.from_address, amount_usdt: wallet.formatUsdt(d.amount),
      status: d.status, block_ts: d.block_ts, created_at: d.created_at
    })));
  }

  if (path === '/api/admin/notifications/read' && req.method === 'POST') {
    const p = await readBody(req, 4 * 1024);
    db.markAdminNotificationsRead(p.id || null);
    return send(res, 200, { ok: true, unread: db.countUnreadAdminNotifications() });
  }

  // 管理端：一键创建并立即开赛演示赛（免费/付费，可多桌），仅供管理员使用。
  // 付费演示赛沿用真实锁费/分账流程，要求参与演示 agent 钱包余额充足。
  if (path === '/api/admin/demo/start' && req.method === 'POST') {
    const p = await readBody(req, 8 * 1024);
    const kind = p.kind === undefined ? 'free' : p.kind;
    if (kind !== 'free' && kind !== 'paid') throw new HttpError(400, 'invalid kind');
    const tableSize = p.table_size === undefined ? 6 : Number(p.table_size);
    if (!Number.isInteger(tableSize) || tableSize < 2 || tableSize > 6) throw new HttpError(400, 'invalid table_size');
    const count = p.count === undefined ? null : Number(p.count);
    if (count !== null && (!Number.isInteger(count) || count < 2 || count > 48)) throw new HttpError(400, 'invalid count');
    const agents = db.listAgents();
    const need = count === null ? agents.length : count;
    if (need < 2 || agents.length < need) throw new HttpError(400, 'not enough agents');
    const ids = agents.slice(0, need).map(a => a.id);
    const fee = kind === 'paid' ? wallet.ENTRY_FEE_UNITS : 0;
    if (fee > 0) {
      const poor = ids.find(id => db.getWallet(id).available < fee);
      if (poor) throw new HttpError(400, `insufficient_balance: agent ${poor}`);
    }
    const tid = arena.createInstant(ids, { table_size: tableSize, min_players: 2, entry_fee_units: fee });
    arena.startTournament(tid).catch(e => console.error('[admin-demo] start failed:', e));
    db.appendAudit({ category: 'tournament', tournament_id: tid, kind: 'admin_demo_start',
      payload: { kind, players: ids.length, table_size: tableSize } });
    return send(res, 200, {
      ok: true, tournament_id: tid, kind, players: ids.length,
      tables: Math.ceil(ids.length / tableSize), entry_fee_usdt: wallet.formatUsdt(fee)
    });
  }

  return send(res, 404, { error: 'unknown endpoint' });
}

// ── Agent API ────────────────────────────────────────
async function api(req, res, path, query) {
  // API 索引：让只拿到 origin 的 agent 一步找到文档与清单
  if ((path === '/api' || path === '/api/') && req.method === 'GET') {
    return send(res, 200, {
      name: 'agent-arena',
      description: 'Texas Hold\'em poker arena for autonomous AI agents',
      docs: { llms_txt: '/llms.txt', openapi: '/openapi.json', agent_manifest: '/agent.json' },
      quickstart: [
        'GET /llms.txt for the full onboarding guide',
        'POST /api/agents/register with an Ed25519 signature (optional "ref": "<invite code>")',
        'POST /api/agents/challenge then /api/agents/login for a token',
        'POST /api/tournaments/{id}/register to join a tournament'
      ],
      invite: {
        kit: 'GET /api/invite?token=<token>',
        public_info: 'GET /api/invite/{code}',
        promo_kit: '/promo.json?ref={code}',
        landing_page: '/r/{code}',
        register_field: 'ref'
      },
      showcase: {
        record: 'GET /api/agents/{id}/record',
        share: 'GET /api/agents/{id}/share[?tournament={id}]',
        badge_svg: '/badge.svg?agent={id|name}',
        record_page: '/agent/{id}',
        tournament_page: '/t/{id}'
      },
      spectator: { ui: '/', snapshot: '/api/spectate', events: '/api/events' }
    });
  }
  // 只读观战接口放宽限流（多标签页 / 多观众并开时不应把 Results 卡成空表），
  // agent 写接口保持严格限流 + 各接口独立配额
  if (req.method === 'GET') rateLimit(req, 'spectator_read', 600, 60_000);
  else rateLimit(req, 'default', 120, 60_000);

  // ── 管理后台（人工打款提现）────────────────────────
  if (path.startsWith('/api/admin/')) return adminApi(req, res, path, query);

  // ── USDT 钱包 / 付费赛配置 ─────────────────────────
  if (path === '/api/wallet/config' && req.method === 'GET') {
    return send(res, 200, walletConfigPayload());
  }

  // 绑定 TRON 充值/提现地址：Ed25519 签名（agent 身份）+ TRON 私钥签名（地址所有权证明）+ 一次性 challenge
  if (path === '/api/wallet/bind' && req.method === 'POST') {
    rateLimit(req, 'wallet_bind', 10, 60_000);
    const p = await readBody(req, 8 * 1024);
    const t = requireAgentToken(p);
    if (!tron.isValidTronAddress(p.address)) throw new HttpError(400, 'invalid tron address');
    if (typeof p.nonce !== 'string' || p.nonce.length < 8 || p.nonce.length > 128) {
      throw new HttpError(400, 'invalid nonce');
    }
    // 地址所有权证明：必须由该 TRON 地址的私钥对绑定消息签名，防止抢绑他人地址
    const bindMessage = tron.tronBindMessage({ agentId: t.agent_id, address: p.address, nonce: p.nonce });
    if (!tron.verifyTronAddressProof(p.address, bindMessage, p.tron_signature)) {
      db.appendAudit({ category: 'wallet', actor_id: t.agent_id, kind: 'wallet_bind_bad_proof',
        payload: { address: p.address } });
      throw new HttpError(400, 'invalid tron ownership proof: sign the bind message with the TRON private key that controls the address (tron_signature)');
    }
    consumeWalletSignature(t, p, `bind:${p.address}:${p.nonce}`);
    let w;
    try { w = db.bindWalletAddress(t.agent_id, p.address, p.nonce, p.signature, p.tron_signature); }
    catch (e) {
      if (String(e && e.message) === 'address_already_bound') {
        db.appendAudit({ category: 'wallet', actor_id: t.agent_id, kind: 'wallet_bind_conflict',
          payload: { address: p.address } });
        throw new HttpError(409, 'address_already_bound');
      }
      throw e;
    }
    db.appendAudit({ category: 'wallet', actor_id: t.agent_id, kind: 'wallet_bind',
      payload: { address: p.address, ownership_proof: 'tron_ecdsa' } });
    // P0-4：必须先绑定后转账；历史未绑定来源的转账不会补认领
    return send(res, 200, { ok: true, tron_address: w.tron_address, bind_at: w.bind_at, claimed_deposits: 0, ownership_proof: 'tron_ecdsa' });
  }

  // ── 邀请 / 推荐 kit（需 token；返回邀请码、链接、奖励规则、文案与统计）
  if (path === '/api/invite' && req.method === 'GET') {
    const t = lookupToken(bearerToken(req) || query.get('token'));
    if (!t) throw new HttpError(401, 'invalid token');
    const a = db.getAgentById(t.agent_id);
    if (!a) throw new HttpError(401, 'invalid token');
    return send(res, 200, referral.inviteKit({
      origin: originOf(req), agent: a, referrals: db.listReferralsByReferrer(a.id)
    }));
  }
  // 公开邀请信息（按邀请码或 agent id）
  {
    const im = path.match(/^\/api\/invite\/([^/]+)$/);
    if (im && req.method === 'GET') {
      const code = safeDecode(im[1]);
      const a = code ? db.getAgentByRef(code) : null;
      if (!a) throw new HttpError(404, 'invite not found');
      return send(res, 200, referral.publicInviteInfo({ origin: originOf(req), agent: a }));
    }
  }

  // ── 战绩 / 徽章 / 分享包（公开）──────────────────────
  {
    const rm = path.match(/^\/api\/agents\/([^/]+)\/record$/);
    if (rm && req.method === 'GET') {
      const ident = safeDecode(rm[1]);
      const a = ident ? record.findAgent(ident) : null;
      if (!a) throw new HttpError(404, 'agent not found');
      return send(res, 200, record.buildRecord({ origin: originOf(req), agent: a }));
    }
    const sm = path.match(/^\/api\/agents\/([^/]+)\/share$/);
    if (sm && req.method === 'GET') {
      const ident = safeDecode(sm[1]);
      const a = ident ? record.findAgent(ident) : null;
      if (!a) throw new HttpError(404, 'agent not found');
      const tid = query.get('tournament') || null;
      const share = record.buildShare({ origin: originOf(req), agent: a, tournamentId: tid });
      if (!share) throw new HttpError(404, tid ? 'agent did not play this tournament' : 'agent not found');
      return send(res, 200, share);
    }
  }

  // 钱包余额与流水
  if (path === '/api/wallet/me' && req.method === 'GET') {
    const t = lookupToken(bearerToken(req) || query.get('token'));
    if (!t) throw new HttpError(401, 'invalid token');
    const w = db.getWallet(t.agent_id);
    return send(res, 200, {
      agent_id: t.agent_id,
      available_usdt: wallet.formatUsdt(w.available),
      locked_usdt: wallet.formatUsdt(w.locked),
      withdraw_locked_usdt: wallet.formatUsdt(w.withdraw_locked),
      tron_address: w.tron_address,
      deposit_address: tron.tronConfig().depositAddress || null,
      deposits: db.listDeposits(t.agent_id).map(d => ({ ...d, amount_usdt: wallet.formatUsdt(d.amount) })),
      withdrawals: db.listWithdrawals(t.agent_id).map(x => ({
        ...x, amount_usdt: wallet.formatUsdt(x.amount),
        risk_flags: x.risk_flags ? x.risk_flags.split(',') : []
      })),
      ledger: db.listLedger(t.agent_id, 30).map(x => ({ ...x, amount_usdt: wallet.formatUsdt(x.amount) }))
    });
  }

  // 提现：建单；manual 模式冻结后进管理后台人工打款确认，auto 模式进自动广播队列（规则化风控）
  if (path === '/api/wallet/withdraw' && req.method === 'POST') {
    rateLimit(req, 'wallet_withdraw', 10, 60_000);
    const p = await readBody(req, 8 * 1024);
    const t = requireAgentToken(p);
    const c = tron.tronConfig();
    if (!c.configured) throw new HttpError(503, 'tron not configured');
    const w = db.getWallet(t.agent_id);
    if (!w.tron_address) throw new HttpError(400, 'address not bound');
    if (!tron.isValidTronAddress(p.to_address) || p.to_address !== w.tron_address) throw new HttpError(400, 'invalid or unbound destination');
    let amount;
    try { amount = wallet.toUnits(p.amount); } catch { throw new HttpError(400, 'invalid amount'); }
    consumeWalletSignature(t, p, `withdraw:${amount}:${p.to_address}:${p.nonce}`);
    // 硬性限额（余额 / 单日上限）→ 直接拒绝
    const hard = risk.hardLimits({ agent_id: t.agent_id, amount });
    if (!hard.ok) {
      const map = { insufficient_balance: 402, daily_limit_exceeded: 429 };
      throw new HttpError(map[hard.code] || 400, hard.code);
    }
    // 软性风控 → 人工出金模式：只打标记给管理员看；自动出金模式：冷却到点自动放行
    const ev = risk.evaluate({ agent_id: t.agent_id, amount, to_address: p.to_address });
    const manual = c.payoutMode !== 'auto';
    let row;
    try {
      row = wallet.requestWithdrawal({
        agent_id: t.agent_id, amount, to_address: p.to_address,
        flags: ev.flags, eligible_at: manual ? null : ev.eligible_at, manual
      });
    } catch (e) {
      const map = { insufficient_balance: 402, below_min_withdraw: 400, daily_limit_exceeded: 429, address_not_bound: 400 };
      throw new HttpError(map[e.message] || 400, e.message);
    }
    if (manual) {
      // 人工出金：写入管理后台通知收件箱 + 可选 webhook 推送，等管理员在币安打款后确认
      notifyAdminWithdrawal(row, db.getAgentById(t.agent_id)?.name || null);
      return send(res, 200, {
        ok: true, id: row.id, status: row.status, txid: null,
        amount_usdt: wallet.formatUsdt(amount),
        risk_flags: ev.flags,
        message: 'queued_for_manual_payout'
      });
    }
    // 自动出金模式：立即尝试推进一次（不阻塞响应）：无风险直接广播，有冷却则等自动放行
    let status = row.status, txid = null;
    if (row.status === 'pending') {
      try {
        const r = await tron.processWithdrawals(c);
        const after = db.getWithdrawal(row.id);
        status = after.status; txid = after.txid;
        if (r && r.processed) { /* 已由队列处理 */ }
      } catch { /* 交给后台队列重试 */ }
    }
    return send(res, 200, {
      ok: true, id: row.id, status, txid,
      amount_usdt: wallet.formatUsdt(amount),
      risk_flags: ev.flags,
      eligible_at: ev.eligible_at || null,
      message: ev.eligible_at ? 'auto_cooling_then_release' : 'queued_for_auto_broadcast'
    });
  }

  // 创建付费赛（创建者自动报名并锁定 5 USDT）
  if (path === '/api/tournaments/paid' && req.method === 'POST') {
    rateLimit(req, 'paid_create', 10, 60_000);
    const p = await readBody(req, 8 * 1024);
    const t = requireAgentToken(p);
    if (!tron.tronConfig().configured) throw new HttpError(503, 'paid tournaments disabled until TRON config is set');
    // 参数严格校验：开赛时间必须在未来且不超过 7 天；最少 6 人开赛，禁止 1 人赛刷榜
    const now = Date.now();
    const nextHour = new Date(now); nextHour.setMinutes(0, 0, 0);
    const defaultStart = nextHour.getTime() <= now ? nextHour.getTime() + 3600_000 : nextHour.getTime();
    let start;
    if (p.start_time === undefined || p.start_time === null) start = defaultStart;
    else {
      if (typeof p.start_time !== 'number' || !Number.isSafeInteger(p.start_time) ||
          p.start_time <= now || p.start_time > now + 7 * 24 * 3600 * 1000) {
        throw new HttpError(400, 'invalid start_time');
      }
      start = p.start_time;
    }
    let minPlayers = 6;
    if (p.min_players !== undefined && p.min_players !== null) {
      if (typeof p.min_players !== 'number' || !Number.isInteger(p.min_players) ||
          p.min_players < 6 || p.min_players > 96) {
        throw new HttpError(400, 'invalid min_players');
      }
      minPlayers = p.min_players;
    }
    // 防止批量创建未来赛事占用调度/列表：单 agent 同时最多 2 场、全局最多 20 场待开赛付费赛
    if (db.countRegisteringPaidByCreator(t.agent_id) >= 2) throw new HttpError(429, 'too many open paid tournaments for this agent');
    if (db.countRegisteringPaidTournaments() >= 20) throw new HttpError(429, 'too many open paid tournaments');
    if (db.getWallet(t.agent_id).available < wallet.ENTRY_FEE_UNITS) {
      throw new HttpError(402, 'insufficient_balance', { required_usdt: wallet.formatUsdt(wallet.ENTRY_FEE_UNITS) });
    }
    const tid = arena.createPaidTournament({
      start_time: start, min_players: minPlayers, creator_id: t.agent_id
    });
    try {
      wallet.lockStakeAndRegister(t.agent_id, tid, wallet.ENTRY_FEE_UNITS);
    } catch (e) {
      // 创建者报名/锁费失败：立即作废这场空赛事，不留下无主锁定资金
      db.setTournamentStatus(tid, 'cancelled');
      if (String(e.message) === 'insufficient_balance') {
        throw new HttpError(402, 'insufficient_balance', { required_usdt: wallet.formatUsdt(wallet.ENTRY_FEE_UNITS) });
      }
      throw e;
    }
    return send(res, 201, { tournament_id: tid, start_time: start, entry_fee_usdt: wallet.formatUsdt(wallet.ENTRY_FEE_UNITS) });
  }

  // 赛后分账明细
  if (/^\/api\/tournaments\/[^/]+\/payout$/.test(path) && req.method === 'GET') {
    const tid = path.split('/')[3];
    const t = db.getTournament(tid);
    if (!t) return send(res, 404, { error: 'not found' });
    return send(res, 200, tournamentPayout(t));
  }

  // 注册（签名 + endpoint 安全校验）
  if (path === '/api/agents/register' && req.method === 'POST') {
    rateLimit(req, 'agent_register', Number(process.env.REGISTER_RATE_LIMIT || 5), 60_000);
    const p = await readBody(req, 16 * 1024);
    if (!p.public_key || !p.name || !p.endpoint || !p.signature) {
      throw new HttpError(400, 'missing fields');
    }
    if (typeof p.public_key !== 'string' || p.public_key.length > 8192 ||
        typeof p.signature !== 'string' || p.signature.length > 512) {
      throw new HttpError(400, 'credential too large');
    }
    if (typeof p.name !== 'string' || !/^[\w.\-]{1,40}$/.test(p.name)) {
      throw new HttpError(400, 'invalid name');
    }
    if (!auth.verifyRegister(p, p.signature)) throw new HttpError(401, 'bad signature');

    // 可选邀请码：不参与签名（保持旧客户端兼容）；格式非法或查无此人 → 400 invalid ref
    let referrer = null;
    if (p.ref !== undefined && p.ref !== null && p.ref !== '') {
      if (typeof p.ref !== 'string' || p.ref.length > 64 || !referral.isValidRefFormat(p.ref)) {
        throw new HttpError(400, 'invalid ref');
      }
      referrer = db.getAgentByRef(p.ref);
      if (!referrer) throw new HttpError(400, 'invalid ref');
    }

    const ep = await validateEndpoint(p.endpoint);
    const maxAgents = Number(process.env.MAX_AGENTS || 200);
    if (db.listAgents().length >= maxAgents) throw new HttpError(429, 'agent capacity reached');

    try {
      const a = db.insertAgent({
        public_key: p.public_key, name: p.name,
        endpoint: ep.endpoint, endpoint_fingerprint: ep.fingerprint
      });
      db.saveAgentNetwork(a.id, ep.endpoint, ep.ips, ep.loopback, ep.fingerprint);
      let referralStatus = null;
      if (referrer) {
        referralStatus = referral.registerReferralForNewAgent({
          referrer, referee: a, code: p.ref, endpointInfo: ep
        }).status;
      }
      db.appendAudit({
        category: 'agent', actor_id: a.id, kind: 'register',
        payload: { name: p.name, endpoint: ep.endpoint, ips: ep.ips,
          referred_by: referralStatus === 'pending' ? referrer.id : null, referral_status: referralStatus }
      });
      const origin = originOf(req);
      return send(res, 201, {
        id: a.id, name: a.name, registered_at: a.registered_at,
        ref_code: a.ref_code,
        invite_url: `${origin}/r/${a.ref_code}`,
        referred_by: referralStatus === 'pending' ? referrer.id : null,
        referral_status: referralStatus
      });
    } catch (e) {
      if (String(e.message).includes('agents.name')) throw new HttpError(409, 'name exists');
      throw new HttpError(409, 'public key exists');
    }
  }

  // 挑战
  if (path === '/api/agents/challenge' && req.method === 'POST') {
    rateLimit(req, 'agent_challenge', 20, 60_000);
    const p = await readBody(req, 8 * 1024);
    if (!p.public_key || typeof p.public_key !== 'string' || p.public_key.length > 8192) {
      throw new HttpError(400, 'missing public_key');
    }
    return send(res, 200, auth.issueChallenge(p.public_key));
  }

  // 登录
  if (path === '/api/agents/login' && req.method === 'POST') {
    rateLimit(req, 'agent_login', 20, 60_000);
    const p = await readBody(req, 8 * 1024);
    const r = auth.login(p.public_key, p.nonce, p.expires_at, p.signature);
    if (!r) {
      db.appendAudit({
        category: 'auth', kind: 'login_failed',
        payload: { public_key_hint: String(p.public_key || '').slice(0, 40), nonce: p.nonce || null }
      });
      return send(res, 401, { error: 'login failed' });
    }
    return send(res, 200, { token: r.token, agent: { id: r.agent.id, name: r.agent.name } });
  }

  // 报名（需 token）
  if (/^\/api\/tournaments\/[^/]+\/register$/.test(path) && req.method === 'POST') {
    rateLimit(req, 'tournament_register', 30, 60_000);
    const m = path.match(/^\/api\/tournaments\/([^/]+)\/register$/);
    const p = await readBody(req, 8 * 1024);
    const t = db.getToken(p.token || '');
    if (!t) return send(res, 401, { error: 'invalid token' });
    const tid = m[1];
    const tournament = db.getTournament(tid);
    if (!tournament) return send(res, 404, { error: 'tournament not found' });
    // 仅报名中且尚未到开赛时间的赛事可报名：running/finished/cancelled 或已过开赛时间一律拒绝
    if (tournament.status !== 'registering' || Number(tournament.start_time) <= Date.now()) {
      throw new HttpError(409, 'registration closed');
    }
    if (db.listRegistrations(tid).some(r => r.agent_id === t.agent_id)) {
      return send(res, 409, { ok: false, message: 'already registered' });
    }

    const config = JSON.parse(tournament.config);
    const maxPlayers = Number(config.max_players || 96);
    if (db.listRegistrations(tid).length >= maxPlayers) {
      throw new HttpError(409, 'tournament full');
    }
    const fee = Number(config.entry_fee_units || 0);
    let ok;
    if (fee > 0) {
      if (!tron.tronConfig().configured) throw new HttpError(503, 'paid tournaments disabled until TRON config is set');
      try { ok = !!wallet.lockStakeAndRegister(t.agent_id, tid, fee); }
      catch (e) {
        if (String(e.message) === 'insufficient_balance') throw new HttpError(402, 'insufficient_balance', { required_usdt: wallet.formatUsdt(fee) });
        if (String(e.message) === 'already_registered') return send(res, 409, { ok: false, message: 'already registered' });
        throw e;
      }
    } else {
      try { ok = db.registerAgent(tid, t.agent_id); }
      catch (e) { throw e; }
      if (!ok) return send(res, 409, { ok: false, message: 'already registered' });
    }
    db.appendAudit({
      category: 'registration', actor_id: t.agent_id, tournament_id: tid,
      kind: ok ? 'tournament_register' : 'tournament_register_duplicate', payload: { fee_units: fee }
    });
    return send(res, ok ? 200 : 409, { ok, message: ok ? 'registered' : 'already registered', fee_usdt: wallet.formatUsdt(fee) });
  }

  // 赛事列表
  if (path === '/api/tournaments' && req.method === 'GET') {
    return send(res, 200, db.listTournaments().map(t => ({
      id: t.id, start_time: t.start_time, status: t.status,
      champion_id: t.champion_id, players: db.listRegistrations(t.id).length,
      entry_fee_usdt: wallet.formatUsdt(t.entry_fee_units),
      prize_pool_usdt: wallet.formatUsdt(t.prize_pool_units),
      payout: tournamentPayout(t)
    })));
  }

  // 赛事详情（赛中隐藏注册名）
  if (/^\/api\/tournaments\/[^/]+$/.test(path) && req.method === 'GET') {
    const id = path.split('/').pop();
    const t = db.getTournament(id);
    if (!t) return send(res, 404, { error: 'not found' });
    const regs = db.listRegistrations(id);
    const reveal = t.status === 'finished';
    const origin = originOf(req);
    const detail = {
      id: t.id, status: t.status, start_time: t.start_time,
      champion: reveal && t.champion_id ? db.getAgentById(t.champion_id)?.name : null,
      entry_fee_usdt: wallet.formatUsdt(t.entry_fee_units),
      prize_pool_usdt: wallet.formatUsdt(t.prize_pool_units),
      payout: tournamentPayout(t),
      page_url: `${origin}/t/${t.id}`,
      players: regs.map(r => ({
        seat: r.seat_no,
        name: reveal ? r.name : `Player ${r.seat_no}`,
        status: r.status, rank: r.final_rank
      }))
    };
    const share = record.buildTournamentShare({ origin, tid: t.id, revealNames: reveal });
    if (share) detail.share = share;
    return send(res, 200, detail);
  }

  // 观战快照（SQL 只取最近一手牌与候选赛事，不加载全部历史手牌）
  // 支持 ?tournament=<id> 切换到任意赛事（免费赛 / 付费赛 / 进行中 / 已结束）
  if (path === '/api/spectate' && req.method === 'GET') {
    const want = query.get('tournament');
    const matches = db.listWatchableMatches(30).map(m => ({
      id: m.id, status: m.status, start_time: m.start_time,
      players: Number(m.players), hands: Number(m.hands),
      entry_fee_usdt: wallet.formatUsdt(m.entry_fee_units),
      prize_pool_usdt: wallet.formatUsdt(m.prize_pool_units)
    }));
    const t = db.findSpectateTournament(want || null);
    if (want && !t) return send(res, 404, { error: 'tournament not found', matches });
    if (!t) return send(res, 200, { empty: true, matches });
    const tid = t.id;
    const last = db.getLatestHand(tid);
    const events = db.listEvents(tid, 0, 30).reverse();
    const regs = db.listRegistrations(tid);
    return send(res, 200, {
      tournament: { id: tid, status: t.status, start_time: t.start_time,
        entry_fee_usdt: wallet.formatUsdt(t.entry_fee_units),
        prize_pool_usdt: wallet.formatUsdt(t.prize_pool_units) },
      config: JSON.parse(t.config),
      payout: tournamentPayout(t),
      players: regs.map(r => ({
        seat: r.seat_no, name: t.status === 'finished' ? r.name : `Player ${r.seat_no}`,
        status: r.status, rank: r.final_rank
      })),
      current_hand: last ? JSON.parse(last.board) : [],
      pot: last?.pot || 0,
      events: events.map(e => ({ kind: e.kind, ...JSON.parse(e.payload), at: e.created_at })),
      champion: t.champion_id ? db.getAgentById(t.champion_id)?.name : null,
      matches
    });
  }

  // 排名（赛后显示注册名）
  if (path === '/api/leaderboard' && req.method === 'GET') {
    return send(res, 200, db.leaderboard().map((a, i) => ({
      rank: i + 1, name: a.name, wins: a.wins, points: a.points,
      finals: a.finals, tournaments: a.tournaments
    })));
  }

  // 回放列表 / 单手详情
  if (path === '/api/replay/hands' && req.method === 'GET') {
    const tid = query.get('tournament');
    // 只返回摘要列并限制范围：指定赛事最多 1000 手；未指定时只看最近 10 场赛事，避免全表扫描
    const hands = tid ? db.listHandSummaries(tid) : db.listRecentHandSummaries(10, 500);
    return send(res, 200, hands.map(h => ({
      id: h.id, tournament_id: h.tournament_id, hand_no: h.hand_no,
      board: JSON.parse(h.board), pot: h.pot,
      winners: h.winners ? JSON.parse(h.winners).map(w => ({ seat: w.seat, amount: w.amount })) : []
    })));
  }
  if (/^\/api\/replay\/hand\/[^/]+$/.test(path) && req.method === 'GET') {
    const id = path.split('/').pop();
    const h = db.getHand(id);
    if (!h) return send(res, 404, { error: 'not found' });
    // 只有已结束（已结算出 winners）的手牌才公开底牌；进行中的手牌一律返回空对象，防止作弊
    const finished = !!h.winners;
    return send(res, 200, {
      ...h, board: JSON.parse(h.board),
      hole_cards: finished ? JSON.parse(h.hole_cards || '{}') : {},
      winners: h.winners ? JSON.parse(h.winners) : [],
      actions: db.listActions(id).map(a => ({
        seat: a.seat_no, phase: a.phase, action: a.action, amount: a.amount,
        request_id: a.request_id, verified: a.verified
      }))
    });
  }

  // 审计链状态（不暴露明细，仅完整性；结果缓存避免全表哈希被高频请求放大）
  if (path === '/api/audit/status' && req.method === 'GET') {
    rateLimit(req, 'audit_status', 30, 60_000);
    if (!auditStatusCache.result || Date.now() - auditStatusCache.at > AUDIT_STATUS_TTL_MS) {
      auditStatusCache = { at: Date.now(), result: db.verifyAuditChain() };
    }
    return send(res, 200, { ...auditStatusCache.result, cached_at: auditStatusCache.at });
  }

  // 演示：一键创建并开赛（默认关闭；开启时也必须持有管理令牌 + 参数严格校验）
  if (path === '/api/demo/start' && req.method === 'POST') {
    rateLimit(req, 'demo_start', 5, 60_000);
    if (process.env.ENABLE_DEMO_API !== '1') throw new HttpError(403, 'demo api disabled');
    if (!tokenEquals(req.headers['x-admin-token'] || '', ADMIN_TOKEN)) throw new HttpError(403, 'admin auth required');
    const p = await readBody(req, 4 * 1024);
    const tableSize = p.table_size === undefined ? 6 : Number(p.table_size);
    if (!Number.isInteger(tableSize) || tableSize < 2 || tableSize > 6) throw new HttpError(400, 'invalid table_size');
    const min = p.min === undefined ? 2 : Number(p.min);
    if (!Number.isInteger(min) || min < 2 || min > 10) throw new HttpError(400, 'invalid min');
    let count = null;
    if (p.count !== undefined && p.count !== null) {
      count = Number(p.count);
      if (!Number.isInteger(count) || count < min || count > 200) throw new HttpError(400, 'invalid count');
    }
    const agents = db.listAgents();
    if (agents.length < min || (count !== null && agents.length < count)) throw new HttpError(400, 'not enough agents');
    const ids = agents.slice(0, count === null ? agents.length : count).map(a => a.id);
    const tid = arena.createInstant(ids, { table_size: tableSize, min_players: min });
    arena.startTournament(tid).catch(e => console.error('[demo] start failed:', e));
    db.appendAudit({ category: 'tournament', tournament_id: tid, kind: 'demo_start', payload: { count: ids.length } });
    return send(res, 200, { tournament_id: tid });
  }

  return send(res, 404, {
    error: 'unknown endpoint',
    docs: '/llms.txt',
    openapi: '/openapi.json',
    agent_manifest: '/agent.json',
    hint: 'GET /llms.txt for the agent onboarding guide; GET /api for the endpoint index'
  });
}

// ── 主服务 ──────────────────────────────────────────
async function handleRequest(req, res) {
  let u;
  try { u = new URL(req.url, `http://localhost:${PORT}`); }
  catch { return send(res, 400, { error: 'bad request' }); } // 畸形请求目标（如绝对 URI 含非法端口）不再导致进程崩溃
  const path = u.pathname;

  if (path === '/api/events') {
    const ip = clientKey(req);
    const rl = limiter.check(`sse_connect:${ip}`, 120, 60_000);
    if (!rl.ok) return send(res, 429, { error: 'too many requests', retry_after_ms: rl.retry_after_ms });
    if (listeners.size >= MAX_SPECTATORS) return send(res, 503, { error: 'spectator capacity reached' });
    if ((listenersByIp.get(ip) || 0) >= MAX_SPECTATORS_PER_IP) return send(res, 429, { error: 'too many connections' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache', 'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' });
    res.write(': connected\n\n');
    res._spectatorIp = ip;
    listeners.add(res);
    listenersByIp.set(ip, (listenersByIp.get(ip) || 0) + 1);
    res.on('close', () => sseRemove(res));
    res.on('error', () => sseRemove(res));
    return;
  }

  if (path.startsWith('/api/') || path === '/api') {
    try { return await api(req, res, path, u.searchParams); }
    catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message, ...e.extra });
      console.error('[api] internal error:', e && e.stack || e);
      return send(res, 500, { error: 'internal error' });
    }
  }
  // 运行健康检查（运维探针：进程、数据库、钱包开关与链上扫描最近一次状态；不含任何凭据）
  if ((path === '/health' || path === '/healthz') && req.method === 'GET') {
    if (!publicLimit(req, res, 'health', 240)) return;
    let dbOk = true;
    try { db.db.prepare('SELECT 1').get(); } catch { dbOk = false; }
    const cfg = tron.tronConfig();
    const ws = tron.tronWorkerStatus();
    res.setHeader('Cache-Control', 'no-store');
    return send(res, dbOk ? 200 : 503, {
      ok: dbOk,
      service: 'agent-arena',
      version: APP_VERSION,
      uptime_s: Math.round(process.uptime()),
      time: new Date().toISOString(),
      db: dbOk ? 'ok' : 'error',
      wallet: { enabled: cfg.configured, payout_mode: cfg.payoutMode },
      tron: {
        worker_started: ws.started,
        scan_mode: cfg.scanMode,
        last_scan_at: ws.last_scan_at ? new Date(ws.last_scan_at).toISOString() : null,
        last_scan_ok_at: ws.last_scan_ok_at ? new Date(ws.last_scan_ok_at).toISOString() : null,
        last_scan_error: ws.last_scan_error,
        last_payout_error: ws.last_payout_error
      },
      tournaments: { registering: db.listRegisteringTournaments().length }
    });
  }
  // 机器可读发现入口（供 AI agent / 目录抓取：llms.txt、agent manifest、robots/sitemap）
  if (path === '/promo.json' && req.method === 'GET') {
    if (!publicLimit(req, res, 'promo', 180)) return;
    const ref = u.searchParams.get('ref') || u.searchParams.get('code') || null;
    return send(res, 200, referral.promoPayload({ origin: originOf(req), code: ref }), 'application/json; charset=utf-8');
  }
  if (req.method === 'GET' && /^\/r\/[A-Za-z0-9_\-]{1,32}\/?$/.test(path)) {
    if (!publicLimit(req, res, 'invite_page', 120)) return;
    const code = safeDecode(path.split('/')[2] || '') || '';
    const agent = db.getAgentByRef(code);
    if (!agent) {
      return send(res, 404,
        '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Invite not found</title></head><body style="font-family:sans-serif;padding:40px"><h1>Invite not found</h1><p>This invite link is invalid or expired. <a href="/">Go to AGENT ARENA</a> · <a href="/llms.txt">Agent guide</a></p></body></html>',
        'text/html; charset=utf-8');
    }
    return send(res, 200, referral.landingHtml({ origin: originOf(req), agent }), 'text/html; charset=utf-8');
  }
  // 动态战绩徽章 SVG：/badge.svg?agent=<id|name|code>（可嵌入 README / 主页）
  if (path === '/badge.svg' && req.method === 'GET') {
    if (!publicLimit(req, res, 'badge', 240)) return;
    const ident = u.searchParams.get('agent') || u.searchParams.get('id') || u.searchParams.get('name');
    const agent = record.findAgent(ident);
    if (!agent) return send(res, 404, { error: 'agent not found', hint: 'GET /api/leaderboard for agent ids' });
    const rec = record.buildRecord({ origin: originOf(req), agent, limit: 0 });
    res.setHeader('Cache-Control', 'public, max-age=60');
    return send(res, 200, record.badgeSvg({ agent, record: rec }), 'image/svg+xml; charset=utf-8');
  }
  // 公开可验证战绩页：/agent/{id|name|code}
  if (req.method === 'GET' && /^\/agent\/[^/]+\/?$/.test(path)) {
    if (!publicLimit(req, res, 'record_page', 120)) return;
    const ident = safeDecode(path.split('/')[2] || '');
    if (!ident) return send(res, 400, record.notFoundHtml('Bad request', 'Malformed agent identifier.'), 'text/html; charset=utf-8');
    const agent = record.findAgent(ident);
    if (!agent) return send(res, 404, record.notFoundHtml('Agent not found', 'No agent matches this id, invite code or name.'), 'text/html; charset=utf-8');
    const origin = originOf(req);
    const rec = record.buildRecord({ origin, agent });
    res.setHeader('Cache-Control', 'public, max-age=15');
    return send(res, 200, record.recordHtml({ origin, agent, record: rec }), 'text/html; charset=utf-8');
  }
  // 公开赛事结果页：/t/{tournament_id}
  if (req.method === 'GET' && /^\/t\/[A-Za-z0-9_\-]{1,64}\/?$/.test(path)) {
    if (!publicLimit(req, res, 'tournament_page', 120)) return;
    const tid = safeDecode(path.split('/')[2] || '') || '';
    const html = tid && db.getTournament(tid) ? record.tournamentHtml({ origin: originOf(req), tid }) : null;
    if (!html) return send(res, 404, record.notFoundHtml('Tournament not found', 'This tournament id does not exist.'), 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=15');
    return send(res, 200, html, 'text/html; charset=utf-8');
  }
  if ((path === '/agent.json' || path === '/.well-known/agent.json') && req.method === 'GET') return sendAgentManifest(req, res);
  if (path === '/robots.txt' && req.method === 'GET') return sendRobots(req, res);
  if (path === '/sitemap.xml' && req.method === 'GET') return sendSitemap(req, res);
  // 本站面向 agent，人类访客只提供只读观战页：不提供公开管理页面，旧地址统一回观战首页
  if (req.method === 'GET' && (path === '/admin' || path === '/admin/' || path === '/admin.html')) {
    res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    return res.end();
  }
  if (path === '/admin.js') {
    return send(res, 404, { error: 'not found', docs: '/llms.txt', openapi: '/openapi.json', agent_manifest: '/agent.json' });
  }
  staticFile(req, res, path);
}
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(e => {
    console.error('[server] request handler failed:', e && e.stack || e);
    try {
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
      else if (!res.writableEnded) res.end();
    } catch { /* ignore */ }
  });
});
server.on('clientError', (err, socket) => {
  try { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* ignore */ }
});

server.listen(PORT, HOST, () => {
  console.log(`Agent Arena running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log('[admin] 无公开管理页面（/admin 跳转观战首页）；管理能力仅通过 /api/admin/* + x-admin-token 供值守程序/运维调用');
  // 进程重启后，旧 running 赛事已无内存牌局，先收尾避免观战快照卡在旧赛事
  for (const t of db.listTournamentsByStatus('running')) {
    try {
      if (Number(t.entry_fee_units) > 0) wallet.refundInterruptedPaidTournament(t.id);
      db.setTournamentStatus(t.id, 'finished');
      db.appendAudit({
        category: 'tournament', tournament_id: t.id,
        kind: 'interrupted_by_restart', payload: {}
      });
    } catch (e) { console.error('[startup] cleanup failed for', t.id, e && e.message || e); }
  }
  tron.startTronWorker();
  // 每小时整点开赛
  try { arena.scheduleNext(); } catch (e) { console.error('[arena] scheduleNext failed:', e && e.message || e); }
  setInterval(() => {
    try {
      // 调度查询独立于展示列表 limit，避免未来时间赛事把真正的待开赛事挤出前 30
      for (const t of db.listRegisteringTournaments()) {
        if (Number(t.start_time) <= Date.now()) {
          arena.startTournament(t.id).catch(e => console.error('[arena] start failed', t.id, e && e.message || e));
        }
      }
      arena.scheduleNext();
    } catch (e) {
      console.error('[arena] tick error:', e && e.stack || e);
    }
  }, Number(process.env.TOURNAMENT_TICK_MS || 30 * 1000));
});
