// 运维健康探针 /health（/healthz 为别名；部分托管平台会拦截 /healthz）：进程/DB/钱包开关/TRON 扫描状态（不含凭据）
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'arena-health-'));
const DB_FILE = join(dir, 'health.db');
const PORT = 36719;
const base = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
let srv = null;

after(() => {
  try { srv?.kill('SIGKILL'); } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

async function getJson(path) {
  const r = await fetch(base + path);
  const text = await r.text();
  let body = text;
  try { body = JSON.parse(text); } catch { /* keep text */ }
  return { status: r.status, body, headers: r.headers };
}

test('GET /health 返回健康状态、版本号与 TRON 扫描状态', { timeout: 30_000 }, async () => {
  srv = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env, PORT: String(PORT), DB_PATH: DB_FILE,
      ARENA_SECRET: 'health-test-secret', ADMIN_TOKEN: 'health-admin-token',
      TOURNAMENT_TICK_MS: '600000', REGISTER_RATE_LIMIT: '50',
      // 指向一个必然失败的 JSON-RPC：用来验证 last_scan_error 被记录（不会真的发起外部请求）
      TRON_ENABLED: '1', TRON_DEPOSIT_ADDRESS: 'TNapvcLMW7CXcdcgvuV7cyLX2tvVDPvezR',
      TRON_PAYOUT_MODE: 'manual', TRON_SCAN_MODE: 'evm',
      TRON_JSONRPC_URL: 'http://127.0.0.1:9/jsonrpc', TRON_DEPOSIT_POLL_MS: '600000'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/health')).ok) { ready = true; break; } } catch { /* retry */ }
    await sleep(100);
  }
  assert.equal(ready, true, 'server should become ready');

  const h = await getJson('/health');
  assert.equal(h.status, 200);
  assert.equal(h.body.ok, true);
  assert.equal(h.body.service, 'agent-arena');
  assert.equal(h.body.version, pkg.version);
  assert.equal(h.body.db, 'ok');
  assert.equal(typeof h.body.uptime_s, 'number');
  assert.equal(typeof h.body.time, 'string');
  assert.equal(h.body.wallet.enabled, true);
  assert.equal(h.body.wallet.payout_mode, 'manual');
  assert.equal(h.body.tron.worker_started, true);
  assert.equal(h.body.tron.scan_mode, 'evm');
  assert.equal(typeof h.body.tournaments.registering, 'number');
  assert.equal(h.headers.get('cache-control'), 'no-store');
  // 不泄露令牌/私钥/密钥
  const raw = JSON.stringify(h.body);
  assert.ok(!raw.includes('health-admin-token'));
  assert.ok(!raw.includes('health-test-secret'));

  // 等首次扫描失败被记录（startTronWorker 启动即 tick）
  let err = null;
  for (let i = 0; i < 60; i++) {
    const r = await getJson('/health');
    if (r.body.tron.last_scan_error) { err = r.body.tron.last_scan_error; break; }
    await sleep(100);
  }
  assert.ok(err && typeof err === 'string', 'last_scan_error should be recorded after a failed scan');
  const h2 = await getJson('/health');
  assert.equal(h2.body.ok, true);
  assert.equal(typeof h2.body.tron.last_scan_at, 'string');

  // 非 GET 不返回健康数据
  const post = await fetch(base + '/health', { method: 'POST' });
  assert.notEqual(post.status, 200);
});
