// 管理通知推送：增量/长轮询接口 + 三类事件（提现申请、充值待核验、充值已入账）统一落库与 ADMIN_WEBHOOK_URL 推送
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const dir = mkdtempSync(join(tmpdir(), 'arena-notify-'));
const DB_FILE = join(dir, 'notify.db');
const PORT = 36728;
const HOOK_PORT = 36729;
const base = `http://127.0.0.1:${PORT}`;
const ADMIN_TOKEN = 'notify-admin-token-xyz';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

process.env.DB_PATH = DB_FILE;
process.env.ADMIN_WEBHOOK_URL = `http://127.0.0.1:${HOOK_PORT}/hook`;
const db = await import('../src/db.js');
const { notifyAdmin } = await import('../src/notify.js');

const webhookCalls = [];
let resolveHook = null;
const hookSrv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    try { webhookCalls.push(JSON.parse(body)); } catch { webhookCalls.push({ raw: body }); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
    if (resolveHook) { const r = resolveHook; resolveHook = null; r(); }
  });
});
await new Promise((r) => hookSrv.listen(HOOK_PORT, '127.0.0.1', r));

let srv = null;
after(() => {
  try { srv?.kill('SIGKILL'); } catch { /* ignore */ }
  try { hookSrv.close(); } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

async function api(path, token = ADMIN_TOKEN) {
  const headers = token ? { 'x-admin-token': token } : {};
  const r = await fetch(base + path, { headers });
  const text = await r.text();
  let body = text;
  try { body = JSON.parse(text); } catch { /* keep text */ }
  return { status: r.status, body };
}

async function waitHook(n = 1, timeoutMs = 3000) {
  const start = Date.now();
  while (webhookCalls.length < n && Date.now() - start < timeoutMs) await sleep(50);
}

test('管理通知接口鉴权、初始为空', { timeout: 30_000 }, async () => {
  srv = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: DB_FILE,
      ARENA_SECRET: 'notify-test-secret', ADMIN_TOKEN,
      ADMIN_WEBHOOK_URL: `http://127.0.0.1:${HOOK_PORT}/hook`,
      TOURNAMENT_TICK_MS: '600000', REGISTER_RATE_LIMIT: '50'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/health')).ok) { ready = true; break; } } catch { /* retry */ }
    await sleep(100);
  }
  assert.equal(ready, true, 'server should become ready');

  const noAuth = await api('/api/admin/notifications', null);
  assert.equal(noAuth.status, 401);
  const badAuth = await api('/api/admin/notifications', 'wrong-token');
  assert.equal(badAuth.status, 401);

  const first = await api('/api/admin/notifications');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.notifications, []);
  assert.equal(first.body.latest_id, 0);
  assert.equal(typeof first.body.server_time, 'number');

  const bad = await api('/api/admin/notifications?after=abc');
  assert.equal(bad.status, 400);
});

test('长轮询等待新通知：提现申请实时推送并 POST webhook（保留旧字段）', { timeout: 30_000 }, async () => {
  const t0 = Date.now();
  const pending = api('/api/admin/notifications?after=0&wait=6');
  await sleep(400);
  notifyAdmin({
    kind: 'withdrawal_requested',
    title: '提现申请 5.00 USDT · NotifyBot',
    body: '目标地址 TTestAddr · 风控标记: first_withdrawal',
    ref_id: 'W-abc123',
    extra: {
      id: 'W-abc123', agent_id: 7, agent_name: 'NotifyBot',
      amount_usdt: '5.00', to_address: 'TTestAddr', risk_flags: ['first_withdrawal'], created_at: 1798000000000
    }
  });
  const r = await pending;
  const elapsed = Date.now() - t0;
  assert.equal(r.status, 200);
  assert.equal(r.body.notifications.length, 1);
  const n = r.body.notifications[0];
  assert.equal(n.kind, 'withdrawal_requested');
  assert.equal(n.ref_id, 'W-abc123');
  assert.equal(r.body.latest_id, n.id);
  assert.ok(elapsed >= 350 && elapsed < 5000, 'long-poll should return as soon as the notification arrives (elapsed=' + elapsed + 'ms)');
  assert.equal(db.latestAdminNotificationId(), n.id);

  await waitHook(1);
  assert.equal(webhookCalls.length, 1);
  const p = webhookCalls[0];
  assert.equal(p.type, 'withdrawal_requested');
  assert.equal(p.notification_id, n.id);
  assert.equal(p.id, 'W-abc123');
  assert.equal(p.amount_usdt, '5.00');
  assert.equal(p.to_address, 'TTestAddr');
  assert.deepEqual(p.risk_flags, ['first_withdrawal']);
  assert.equal(p.title, '提现申请 5.00 USDT · NotifyBot');
});

test('增量拉取按 id 正序；充值待核验与已入账都入队并推送', { timeout: 30_000 }, async () => {
  const before = (await api('/api/admin/notifications')).body;
  const firstId = before.latest_id;

  const unv = notifyAdmin({
    kind: 'deposit_unverified', title: '充值待核验 2.00 USDT',
    body: '交易 deadbeef… 未获两个独立数据源一致确认，已暂缓入账。来源 TFrom',
    ref_id: 'deadbeef'.repeat(8),
    extra: { txid: 'deadbeef'.repeat(8), log_index: 0, from_address: 'TFrom', amount_usdt: '2.00', reason: 'single_source' }
  });
  const cred = notifyAdmin({
    kind: 'deposit_credited', title: '充值已入账 10.00 USDT · NotifyBot',
    body: '交易 cafebabe… 来源 TFrom，已获两个独立数据源一致确认并入账',
    ref_id: 'cafebabe'.repeat(8),
    extra: { txid: 'cafebabe'.repeat(8), log_index: 0, agent_id: 7, agent_name: 'NotifyBot', amount_usdt: '10.00', from_address: 'TFrom' }
  });

  const inc = await api(`/api/admin/notifications?after=${firstId}&wait=0`);
  assert.equal(inc.status, 200);
  assert.deepEqual(inc.body.notifications.map((x) => x.id), [unv.id, cred.id]);
  assert.deepEqual(inc.body.notifications.map((x) => x.kind), ['deposit_unverified', 'deposit_credited']);
  assert.equal(inc.body.latest_id, cred.id);
  // 已读过的 after 不再返回旧记录
  const again = await api(`/api/admin/notifications?after=${cred.id}&wait=0`);
  assert.deepEqual(again.body.notifications, []);
  assert.equal(again.body.latest_id, cred.id);

  await waitHook(3);
  assert.deepEqual(webhookCalls.map((x) => x.type), ['withdrawal_requested', 'deposit_unverified', 'deposit_credited']);
  assert.equal(webhookCalls[1].reason, 'single_source');
  assert.equal(webhookCalls[2].agent_name, 'NotifyBot');

  // 无新通知时 wait=1 会挂起约 1 秒后返回空
  const t0 = Date.now();
  const timed = await api(`/api/admin/notifications?after=${cred.id}&wait=1`);
  const elapsed = Date.now() - t0;
  assert.equal(timed.status, 200);
  assert.deepEqual(timed.body.notifications, []);
  assert.ok(elapsed >= 800 && elapsed < 4000, 'long-poll timeout expected ~1s, got ' + elapsed + 'ms');

  // 最近通知（不带 after）倒序返回，供后台概览使用
  const recent = await api('/api/admin/notifications?limit=2');
  assert.deepEqual(recent.body.notifications.map((x) => x.kind), ['deposit_credited', 'deposit_unverified']);
});
