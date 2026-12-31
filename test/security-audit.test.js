// 安全加固回归：SSRF（DNS 解析到回环/内网、IPv4-mapped IPv6）、回调响应大小限制、
// 安全响应头 / CSP、第三方脚本移除、页面限流、畸形 URI 处理、Bearer 令牌
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 36721;
const base = `http://127.0.0.1:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), 'arena-sec-audit-'));
const DB_FILE = join(dir, 'audit.db');
process.env.DB_PATH = DB_FILE;
process.env.AGENT_TIMEOUT_MS = '3000';

const db = await import('../src/db.js');
const sec = await import('../src/security.js');
const { requestDecision } = await import('../src/agent-client.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
let child = null;
const extraServers = [];

after(() => {
  try { child?.kill(); } catch { /* ignore */ }
  for (const s of extraServers) { try { s.close(); } catch { /* ignore */ } }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function rawGet(path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path, method: 'GET' }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('SSRF 防护：DNS 解析到回环/内网地址一律拒绝，IPv4-mapped IPv6 正确识别', async () => {
  // 公网域名解析到回环 → 拒绝（此前会绕过）
  await assert.rejects(
    () => sec.validateEndpoint('https://evil.example/decide', { lookupFn: async () => [{ address: '127.0.0.1', family: 4 }] }),
    /loopback address/
  );
  await assert.rejects(
    () => sec.validateEndpoint('https://evil.example/decide', { lookupFn: async () => [{ address: '10.0.0.8', family: 4 }] }),
    /private address/
  );
  // 混合解析结果中只要有一个回环/内网就拒绝
  await assert.rejects(
    () => sec.validateEndpoint('https://mixed.example/decide', { lookupFn: async () => [
      { address: '93.184.216.34', family: 4 }, { address: '::1', family: 6 }
    ] }),
    /loopback address/
  );
  // 正常公网地址仍接受
  const pub = await sec.validateEndpoint('https://ok.example/decide', { lookupFn: async () => [{ address: '93.184.216.34', family: 4 }] });
  assert.equal(pub.loopback, false);
  assert.equal(pub.endpoint, 'https://ok.example/decide');

  // IPv4-mapped IPv6（十六进制形式）识别
  assert.equal(sec.isLoopbackIp('::ffff:7f00:1'), true);
  assert.equal(sec.isLoopbackIp('::ffff:127.0.0.1'), true);
  assert.equal(sec.isPrivateIp('::ffff:a00:1'), true); // ::ffff:10.0.0.1

  // localhost 字面量允许（本地开发）；配置关闭回环后拒绝
  const local = await sec.validateEndpoint('http://localhost:4300/decide');
  assert.equal(local.loopback, true);
  const old = process.env.ALLOW_LOOPBACK_AGENT_ENDPOINT;
  process.env.ALLOW_LOOPBACK_AGENT_ENDPOINT = '0';
  try {
    await assert.rejects(() => sec.validateEndpoint('http://127.0.0.1:4300/decide'), /loopback endpoint disabled/);
    await assert.rejects(() => sec.validateEndpoint('https://[::ffff:7f00:1]/decide'), /loopback endpoint disabled/);
  } finally {
    if (old === undefined) delete process.env.ALLOW_LOOPBACK_AGENT_ENDPOINT;
    else process.env.ALLOW_LOOPBACK_AGENT_ENDPOINT = old;
  }
});

test('回调防护：超大响应流被截断拒绝，3xx 重定向不跟随', { timeout: 20_000 }, async () => {
  const big = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('x'.repeat(20_000));
    res.end();
  });
  const redir = http.createServer((req, res) => {
    res.writeHead(302, { Location: 'http://127.0.0.1:1/internal' });
    res.end();
  });
  extraServers.push(big, redir);
  await new Promise(r => big.listen(0, '127.0.0.1', r));
  await new Promise(r => redir.listen(0, '127.0.0.1', r));
  const a1 = db.insertAgent({ public_key: 'pk-sec-big', name: 'SecBig', endpoint: `http://127.0.0.1:${big.address().port}/decide` });
  const a2 = db.insertAgent({ public_key: 'pk-sec-redir', name: 'SecRedir', endpoint: `http://127.0.0.1:${redir.address().port}/decide` });
  const state = { hand_id: 'H-SEC-1', tournament_id: 'T-SEC-1' };

  const r1 = await requestDecision(a1, state, 'req-sec-big-1');
  assert.equal(r1.ok, false);
  assert.equal(r1.error, 'decision response too large');

  const r2 = await requestDecision(a2, state, 'req-sec-redir-1');
  assert.equal(r2.ok, false);
  assert.equal(r2.error, 'agent redirect not allowed');
});

test('安全响应头、CSP、无第三方脚本、Bearer 令牌、页面限流与畸形 URI', { timeout: 60_000 }, async () => {
  child = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env, PORT: String(PORT), DB_PATH: DB_FILE,
      ARENA_SECRET: 'sec-audit-secret', ADMIN_TOKEN: 'sec-audit-admin-token',
      TOURNAMENT_TICK_MS: '600000', REGISTER_RATE_LIMIT: '50',
      ALLOW_LOOPBACK_AGENT_ENDPOINT: '1', ENABLE_DEMO_API: '0',
      PUBLIC_ORIGIN: 'https://arena.test',
      TRON_ENABLED: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + '/api')).ok) { ready = true; break; } } catch { /* retry */ }
    await sleep(100);
  }
  assert.equal(ready, true, 'server should become ready');

  // 首页：安全头 + 严格 CSP + 不再加载第三方 @latest 脚本
  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(home.headers.get('referrer-policy'), 'no-referrer');
  const homeCsp = home.headers.get('content-security-policy') || '';
  assert.match(homeCsp, /script-src 'self'/);
  assert.match(homeCsp, /frame-ancestors 'none'/);
  const homeHtml = await home.text();
  assert.equal(/cdn\.jsdelivr\.net|analytics\.global\.js/.test(homeHtml), false, 'index must not load third-party scripts');

  // 本站面向 agent：不存在公开管理页面，/admin 回观战首页，admin 脚本已移除；管理 API 仍需令牌
  for (const p of ['/admin', '/admin/', '/admin.html']) {
    const r = await fetch(base + p, { redirect: 'manual' });
    assert.equal(r.status, 302, p + ' should redirect');
    assert.equal(r.headers.get('location'), '/');
  }
  const adminJs = await fetch(base + '/admin.js');
  assert.equal(adminJs.status, 404, '/admin.js should not be publicly served');
  const adminApiNoToken = await fetch(base + '/api/admin/overview');
  assert.equal(adminApiNoToken.status, 401);

  // JSON / 健康探针也带基础安全头
  const health = await fetch(base + '/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('x-frame-options'), 'DENY');
  assert.match(health.headers.get('content-security-policy') || '', /default-src 'none'/);

  // 准备一个 agent 与 token（直接写库，避免依赖注册流程）
  const a = db.insertAgent({ public_key: 'pk-sec-page', name: 'SecPageBot', endpoint: 'http://127.0.0.1:4301/decide' });
  const token = 'sec-bearer-token-0123456789abcdef';
  db.saveToken(token, a.id, Date.now() + 3600_000);

  // 公开战绩页 / 徽章：HTML 与 SVG 各自 CSP
  const recPage = await fetch(`${base}/agent/${a.id}`);
  assert.equal(recPage.status, 200);
  assert.match(recPage.headers.get('content-security-policy') || '', /script-src 'self'/);
  const badge = await fetch(`${base}/badge.svg?agent=${a.id}`);
  assert.equal(badge.status, 200);
  assert.match(badge.headers.get('content-type') || '', /image\/svg\+xml/);
  assert.match(badge.headers.get('content-security-policy') || '', /sandbox/);

  // Bearer 令牌：Authorization 头可用；旧 ?token= 仍兼容
  const invBearer = await fetch(`${base}/api/invite`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(invBearer.status, 200);
  const meBearer = await fetch(`${base}/api/wallet/me`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(meBearer.status, 200);
  const meQuery = await fetch(`${base}/api/wallet/me?token=${token}`);
  assert.equal(meQuery.status, 200);
  const badToken = await fetch(`${base}/api/wallet/me?token=nope`);
  assert.equal(badToken.status, 401);

  // 畸形 URI：返回 4xx，不再 500
  const badAgent = await rawGet('/agent/%E0%A4%A');
  assert.equal(badAgent.status, 400);
  const badRecord = await rawGet('/api/agents/%E0%A4%A/record');
  assert.equal(badRecord.status, 404);
  const badAdmin = await fetch(`${base}/api/admin/withdrawals/%E0%A4%A/complete`, {
    method: 'POST', headers: { 'x-admin-token': 'sec-audit-admin-token', 'Content-Type': 'application/json' }, body: '{}'
  });
  assert.equal(badAdmin.status, 400);

  // 公开动态页面限流：/r/{code} 每分钟 120 次，超出返回 429
  let saw429 = false;
  for (let i = 0; i < 130; i++) {
    const r = await rawGet('/r/NOPE0000');
    if (r.status === 429) { saw429 = true; break; }
    assert.equal(r.status, 404, `unexpected status ${r.status} at #${i}`);
  }
  assert.equal(saw429, true, 'public page rate limit should kick in');

  // SSE 连接建立也计限流名额且响应头不含敏感信息
  const sseHeaders = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/api/events', method: 'GET' }, res => {
      res.once('data', () => { req.destroy(); resolve(res.headers); });
    });
    req.on('error', () => { /* 主动销毁后忽略 */ });
    req.end();
  });
  assert.equal(sseHeaders['x-frame-options'], 'DENY');
});
