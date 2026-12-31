import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';

const LOOPBACK_V4 = /^127\./;
const LOOPBACK_V6 = new Set(['::1', '0:0:0:0:0:0:0:1']);

// 把 IPv4-mapped IPv6（含十六进制形式 ::ffff:7f00:1）统一成可判定的地址
function normalizeIp(ip) {
  let v = String(ip || '').trim().toLowerCase();
  if (v.startsWith('[') && v.endsWith(']')) v = v.slice(1, -1);
  if (v.startsWith('::ffff:')) {
    const rest = v.slice(7);
    if (rest.includes('.')) return rest;
    const m = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (m) {
      const hi = parseInt(m[1], 16), lo = parseInt(m[2], 16);
      return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
    }
  }
  return v;
}

export function isLoopbackIp(ip) {
  if (!ip) return false;
  const v = normalizeIp(ip);
  if (isIP(v) === 4) return LOOPBACK_V4.test(v);
  return LOOPBACK_V6.has(v);
}

export function isPrivateIp(ip) {
  if (!ip) return false;
  const v = normalizeIp(ip);
  if (isLoopbackIp(v)) return false;

  if (isIP(v) === 4) {
    const parts = v.split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT（含部分云厂商元数据地址）
    if (a === 127) return false;
    if (a === 0) return true;
    return false;
  }

  if (isIP(v) === 6) {
    const s = v.toLowerCase();
    if (s.startsWith('fc') || s.startsWith('fd')) return true; // unique local
    if (/^fe[89ab]/.test(s)) return true; // link-local
    if (s === '::' || s.startsWith('::ffff:')) return true; // 未识别的 IPv4-mapped
    if (s.startsWith('64:ff9b:')) return true; // NAT64
    if (s.startsWith('ff')) return true; // multicast
    return false;
  }

  return true;
}

export function endpointFingerprint(endpoint) {
  return createHash('sha256').update(endpoint).digest('hex').slice(0, 20);
}

/**
 * 校验 agent 回调端点，阻止明显的 SSRF 风险。
 * - 只允许 http/https
 * - http 仅允许 loopback（本地 demo）
 * - 公网域名解析出的私有/保留 IP 一律拒绝
 * - 禁止 URL 中携带用户名/密码/fragment
 */
export async function validateEndpoint(raw, { lookupFn = lookup } = {}) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 300) {
    throw Object.assign(new Error('invalid endpoint'), { status: 400 });
  }

  let u;
  try { u = new URL(raw); }
  catch { throw Object.assign(new Error('invalid endpoint'), { status: 400 }); }

  if (!['http:', 'https:'].includes(u.protocol)) {
    throw Object.assign(new Error('endpoint protocol not allowed'), { status: 400 });
  }
  if (u.username || u.password || u.hash) {
    throw Object.assign(new Error('endpoint contains forbidden fields'), { status: 400 });
  }

  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const directIp = isIP(host);
  // 只有「字面量回环地址 / localhost」才视为 loopback；公网域名解析到回环地址一律按 SSRF 拒绝
  const loopback = isLoopbackIp(host) || host === 'localhost' || host.endsWith('.localhost');

  if (u.protocol === 'http:' && !loopback) {
    throw Object.assign(new Error('public endpoint must use https'), { status: 400 });
  }
  if (loopback && process.env.ALLOW_LOOPBACK_AGENT_ENDPOINT === '0') {
    throw Object.assign(new Error('loopback endpoint disabled'), { status: 400 });
  }

  let ips = [];
  if (directIp) {
    ips = [host];
  } else {
    try {
      const found = await lookupFn(host, { all: true });
      ips = (Array.isArray(found) ? found : [found]).map(x => x && x.address).filter(Boolean);
    } catch {
      throw Object.assign(new Error('endpoint dns lookup failed'), { status: 400 });
    }
  }
  if (!ips.length) throw Object.assign(new Error('endpoint dns lookup failed'), { status: 400 });

  for (const ip of ips) {
    if (isLoopbackIp(ip)) {
      if (!loopback) {
        throw Object.assign(new Error('endpoint resolves to loopback address'), { status: 400 });
      }
      continue;
    }
    if (isPrivateIp(ip)) {
      throw Object.assign(new Error('endpoint resolves to private address'), { status: 400 });
    }
  }

  const normalized = `${u.protocol}//${u.host}${u.pathname}${u.search}`;
  return {
    endpoint: normalized,
    host,
    ips: [...new Set(ips)],
    loopback,
    fingerprint: endpointFingerprint(normalized)
  };
}

export class RateLimiter {
  constructor() { this.hits = new Map(); }

  check(key, limit, windowMs, nowMs = Date.now()) {
    const arr = (this.hits.get(key) || []).filter(t => nowMs - t < windowMs);
    if (arr.length >= limit) {
      this.hits.set(key, arr);
      return { ok: false, retry_after_ms: Math.max(1, windowMs - (nowMs - arr[0])) };
    }
    arr.push(nowMs);
    this.hits.set(key, arr);

    // 控制内存：简单清理过期桶
    if (this.hits.size > 5000) {
      for (const [k, v] of this.hits) {
        if (!v.some(t => nowMs - t < windowMs)) this.hits.delete(k);
      }
    }
    return { ok: true, remaining: limit - arr.length };
  }
}
