import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { verifySignature } from './auth.js';
import { validateEndpoint } from './security.js';
import * as db from './db.js';

// agent 每次决策的思考时间上限，默认 60 秒（可用 AGENT_TIMEOUT_MS 覆盖）
const TIMEOUT_MS = Number(process.env.AGENT_TIMEOUT_MS || 60000);
const MAX_STRIKES = 3;
const MAX_RESPONSE_BYTES = 16 * 1024;

function flag(agentId, state, kind, severity, detail) {
  try {
    db.flagAgentOnce({
      agent_id: agentId,
      tournament_id: state?.tournament_id || null,
      hand_id: state?.hand_id || null,
      kind, severity, detail
    });
  } catch { /* 审计失败不能阻断牌局 */ }
}

// 按已校验的 IP 发起 POST，主机名仍用于 Host 头与 TLS SNI/证书校验
function postPinned(rawUrl, body, signal, ips) {
  return new Promise((resolve, reject) => {
    const u = new URL(rawUrl);
    const isHttps = u.protocol === 'https:';
    const hostname = u.hostname.replace(/^\[|\]$/g, '');
    const pinned = (Array.isArray(ips) ? ips : []).filter(ip => typeof ip === 'string' && isIP(ip));
    const options = {
      method: 'POST',
      hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: (u.pathname || '/') + (u.search || ''),
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Host': u.host
      },
      signal,
      autoSelectFamily: true,
      lookup: (host, opts, cb) => {
        if (!pinned.length) return cb(new Error('endpoint not resolved'));
        const wantFamily = opts && opts.family ? opts.family : 0;
        if (opts && opts.all) {
          const all = pinned.map(ip => ({ address: ip, family: isIP(ip) })).filter(x => !wantFamily || x.family === wantFamily);
          return cb(null, all.length ? all : [{ address: pinned[0], family: isIP(pinned[0]) }]);
        }
        const pick = pinned.find(ip => !wantFamily || isIP(ip) === wantFamily) || pinned[0];
        return cb(null, pick, isIP(pick));
      }
    };
    const req = (isHttps ? https : http).request(options, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400) { res.resume(); return reject(new Error('agent redirect not allowed')); }
      if (status < 200 || status >= 300) { res.resume(); return reject(new Error('agent HTTP ' + status)); }
      const declared = Number(res.headers['content-length'] || 0);
      if (declared > MAX_RESPONSE_BYTES) { res.resume(); return reject(new Error('decision response too large')); }
      const chunks = [];
      let total = 0;
      let settled = false;
      res.on('data', (c) => {
        if (settled) return;
        total += c.length;
        if (total > MAX_RESPONSE_BYTES) {
          settled = true;
          res.destroy();
          return reject(new Error('decision response too large'));
        }
        chunks.push(c);
      });
      res.on('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
      res.on('error', (e) => { if (!settled) { settled = true; reject(e); } });
    });
    req.on('error', reject);
    req.end(body);
  });
}

// 调用 agent endpoint 获取动作；一次性 request_id + 验签 + 超时 + 连续超时策略
export async function requestDecision(agent, state, requestId) {
  const deadline = Date.now() + TIMEOUT_MS;
  const issued = db.issueDecisionRequest({
    request_id: requestId,
    agent_id: agent.id,
    hand_id: state.hand_id,
    expires_at: deadline + 5000
  });
  if (!issued) {
    flag(agent.id, state, 'duplicate_request_id', 'high', { request_id: requestId });
    return { ok: false, error: 'duplicate_request_id', request_id: requestId, verified: false };
  }

  const payload = {
    ...state,
    request_id: requestId,
    deadline: new Date(deadline).toISOString()
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  let settled = false;
  let data = null;
  const settle = status => {
    if (settled) return;
    settled = true;
    db.resolveDecisionRequest(requestId, status);
  };

  try {
    // 每次请求前重新校验端点（解析 DNS 并拒绝私有/保留地址），并把请求锁定到已校验的 IP 上，
    // 避免 DNS rebinding 在校验与连接之间把域名改指向内网/回环地址。
    let guardTimer;
    let verified;
    try {
      verified = await Promise.race([
        validateEndpoint(agent.endpoint),
        new Promise((_, rej) => { guardTimer = setTimeout(() => rej(new Error('endpoint check timeout')), 3000); })
      ]);
    } finally { clearTimeout(guardTimer); }

    // 使用 Node http/https 按已校验 IP 直连（不再做二次 DNS 解析），绝不跟随 3xx，
    // 响应体流式读取并硬性限制在 MAX_RESPONSE_BYTES 内，防止恶意端点用超大响应耗尽内存。
    const text = await postPinned(verified.endpoint, JSON.stringify(payload), controller.signal, verified.ips);
    data = JSON.parse(text);

    if (data?.type !== 'decision_response') throw new Error('bad decision response type');
    if (data.request_id !== requestId) {
      flag(agent.id, state, 'request_id_mismatch', 'high', {
        expected: requestId, received: data.request_id
      });
      throw new Error('request_id mismatch');
    }
    if (Date.now() > deadline) throw new Error('timeout');

    const action = data.action;
    const amount = Number(data.amount || 0);
    if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('invalid amount');

    // 用服务器签发的 requestId 验签，不接受 agent 自报的其他值
    const signMsg = `${requestId}:${action}:${amount}`;
    if (!verifySignature(agent.public_key, signMsg, data.signature || '')) {
      flag(agent.id, state, 'invalid_signature', 'high', { request_id: requestId, action, amount });
      throw new Error('invalid signature');
    }

    db.consumeDecisionRequest(requestId, agent.id);
    settled = true;
    return {
      ok: true, action, amount,
      signature: data.signature, request_id: requestId, verified: true
    };
  } catch (e) {
    const error = e.name === 'AbortError' ? 'timeout' : (e.message || String(e));
    settle(error === 'timeout' ? 'expired' : 'failed');

    if (error === 'bad decision response type' || error === 'invalid amount') {
      flag(agent.id, state, 'malformed_response', 'warn', { error, request_id: requestId });
    } else if (error === 'decision response too large') {
      flag(agent.id, state, 'oversized_response', 'high', { request_id: requestId });
    } else if (error.startsWith('agent HTTP')) {
      flag(agent.id, state, 'endpoint_http_error', 'warn', { error, request_id: requestId });
    }

    return {
      ok: false, error, request_id: requestId, verified: false,
      signature: data?.signature || null
    };
  } finally {
    clearTimeout(timer);
    if (!settled) settle('failed');
  }
}

export class StrikeTracker {
  constructor() {
    this.counts = new Map();
    this.timeouts = new Map();
  }
  record(agentId, ok, error = null) {
    if (ok) {
      this.counts.set(agentId, 0);
      this.timeouts.set(agentId, 0);
      return false;
    }
    const n = (this.counts.get(agentId) || 0) + 1;
    this.counts.set(agentId, n);
    if (error === 'timeout') this.timeouts.set(agentId, (this.timeouts.get(agentId) || 0) + 1);
    return n >= MAX_STRIKES;
  }
  get(agentId) { return this.counts.get(agentId) || 0; }
  timeoutsOf(agentId) { return this.timeouts.get(agentId) || 0; }
}
