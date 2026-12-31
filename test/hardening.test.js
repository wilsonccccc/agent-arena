// 安全加固回归测试：覆盖 2026-12-24 审计中 P0-1/2/3/5 与 P1 各项修复
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'arena-hardening-'));
process.env.DB_PATH = join(dir, 'unit.db');

const { generateKeypair, signMessage } = await import('../src/auth.js');
const { HandEngine } = await import('../src/poker/engine.js');
const { Arena } = await import('../src/tournament.js');
const db = await import('../src/db.js');
const wallet = await import('../src/wallet.js');
const { deriveTronAddress } = await import('../src/tron.js');

const API_PORT = 36681, AGENT_PORT = 36682;
const ADMIN_TOKEN = 'hardening-admin-token-123456';
const sleep = ms => new Promise(r => setTimeout(r, ms));

let proc = null;
after(() => {
  try { proc?.kill('SIGKILL'); } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

async function call(url, { method = 'GET', body, headers = {} } = {}) {
  const r = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, body: j };
}

function rawRequest(port, text) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => sock.write(text));
    let buf = '';
    sock.on('data', d => buf += d.toString());
    sock.on('close', () => resolve(buf));
    sock.on('error', reject);
    setTimeout(() => { try { sock.destroy(); } catch { /* ignore */ } resolve(buf); }, 3000);
  });
}

test('P1-3 最小加注增量：raise 到 300 后 minRaise=200，下一手最小加注 500', () => {
  const players = [1, 2].map(id => ({ agentId: id, seat: id, stack: 2500 }));
  const h = new HandEngine({ id: 'H-MR', tournamentId: 'T', tableNo: 1, handNo: 1,
    players, dealerSeat: 1, blinds: { sb: 50, bb: 100 }, seed: 'mr' });
  h.start();
  const first = h.nextActor();
  const legal1 = h.availableActions(first);
  assert.equal(legal1.minRaise, 200);
  const r = h.applyAction(first, 'raise', 300);
  assert.equal(r.ok, true);
  assert.equal(h.currentBet, 300);
  assert.equal(h.minRaise, 200, '加注增量应为 300-100=200');
  const second = h.nextActor();
  assert.ok(second);
  const legal2 = h.availableActions(second);
  assert.equal(legal2.minRaise, 500, '最小加注到额应为 300+200=500');
  const bad = h.applyAction(second, 'raise', 400);
  assert.equal(bad.ok, false);
  const good = h.applyAction(second, 'raise', 500);
  assert.equal(good.ok, true);
});

test('P0-3 splitTables 拒绝非法桌人数；createInstant 校验参数', () => {
  const arena = new Arena({ secret: 'x' });
  assert.throws(() => arena.splitTables([1, 2, 3], 0), /invalid table size/);
  assert.throws(() => arena.splitTables([1, 2, 3], -1), /invalid table size/);
  assert.throws(() => arena.createInstant([1, 2], { table_size: -1 }), /invalid table_size/);
  assert.throws(() => arena.createInstant([1, 2], { table_size: 1 }), /invalid table_size/);
});

test('P0-5 createPaidTournament 校验 start_time / min_players', () => {
  const arena = new Arena({ secret: 'x' });
  assert.throws(() => arena.createPaidTournament({ start_time: 1, min_players: 6 }), /invalid_start_time/);
  assert.throws(() => arena.createPaidTournament({ start_time: Date.now() + 60000, min_players: 1 }), /invalid_min_players/);
  assert.throws(() => arena.createPaidTournament({ start_time: Date.now() + 60000, min_players: 5 }), /invalid_min_players/);
});

test('P1-2 人数不足取消赛事只取消一次并置为 cancelled', async () => {
  const ts = Date.now();
  const a = db.insertAgent({ public_key: 'pub-cancel-1', name: 'CancelBot', endpoint: 'https://example.com/a' });
  db.createTournament('T-CXL', ts - 1000, {
    start_chips: 2500, sb: 50, bb: 100, min_players: 6, table_size: 6, max_players: 96, entry_fee_units: 0
  }, 'commit');
  db.registerAgent('T-CXL', a.id);
  const arena = new Arena({ secret: 'x' });
  assert.equal(await arena.startTournament('T-CXL'), false);
  assert.equal(db.getTournament('T-CXL').status, 'cancelled');
  const ev1 = db.listEvents('T-CXL', 0, 100).filter(e => e.kind === 'cancelled').length;
  assert.equal(ev1, 1);
  // 再次调度：状态已不是 registering，不再重复取消/写事件
  assert.equal(await arena.startTournament('T-CXL'), false);
  await sleep(20);
  const ev2 = db.listEvents('T-CXL', 0, 100).filter(e => e.kind === 'cancelled').length;
  assert.equal(ev2, 1);
});

test('P1-6 人工打款 txid 不允许被另一笔提现复用', () => {
  const a = db.insertAgent({ public_key: 'pub-tx-1', name: 'TxBotA', endpoint: 'https://example.com/a' });
  const b = db.insertAgent({ public_key: 'pub-tx-2', name: 'TxBotB', endpoint: 'https://example.com/b' });
  const addrA = deriveTronAddress('11'.repeat(32));
  const addrB = deriveTronAddress('22'.repeat(32));
  wallet.creditDeposit({ txid: 'txd-a', agent_id: a.id, amount: 20_000_000, from_address: addrA });
  wallet.creditDeposit({ txid: 'txd-b', agent_id: b.id, amount: 20_000_000, from_address: addrB });
  db.bindWalletAddress(a.id, addrA, 'n1', 's1');
  db.bindWalletAddress(b.id, addrB, 'n2', 's2');
  const w1 = wallet.requestWithdrawal({ agent_id: a.id, amount: 8_000_000, to_address: addrA, manual: true });
  const w2 = wallet.requestWithdrawal({ agent_id: b.id, amount: 8_000_000, to_address: addrB, manual: true });
  const txid = 'f'.repeat(64);
  wallet.completeManualWithdrawal(w1.id, txid, 'test');
  assert.throws(() => wallet.completeManualWithdrawal(w2.id, txid, 'reuse'), /txid_already_used/);
  assert.equal(db.getWithdrawal(w2.id).status, 'pending_review');
});

test('P0-4 地址唯一绑定：同一 TRON 地址不能被两个 agent 绑定，换绑释放旧地址', () => {
  const a = db.insertAgent({ public_key: 'pub-bind-1', name: 'BindBotA', endpoint: 'https://example.com/ba' });
  const b = db.insertAgent({ public_key: 'pub-bind-2', name: 'BindBotB', endpoint: 'https://example.com/bb' });
  const addr = deriveTronAddress('33'.repeat(32));
  const addr2 = deriveTronAddress('44'.repeat(32));
  db.bindWalletAddress(a.id, addr, 'n1', 's1');
  // b 抢绑同一地址 → 拒绝
  assert.throws(() => db.bindWalletAddress(b.id, addr, 'n2', 's2'), /address_already_bound/);
  assert.equal(db.getWalletByTronAddress(addr).agent_id, a.id, '归属不得被覆盖');
  // 同 agent 重复绑定同一地址幂等
  assert.equal(db.bindWalletAddress(a.id, addr, 'n3', 's3').tron_address, addr);
  // a 换绑到新地址后，旧地址释放，b 可以绑定
  db.bindWalletAddress(a.id, addr2, 'n4', 's4');
  assert.equal(db.getWalletByTronAddress(addr), undefined);
  assert.equal(db.bindWalletAddress(b.id, addr, 'n5', 's5').tron_address, addr);
});

test('P0-1/P0-2/P0-3/P0-5/P1-1 服务端加固（独立进程 + 临时库）', { timeout: 60_000 }, async () => {
  const deposit = deriveTronAddress('aa'.repeat(32));
  proc = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(API_PORT), DB_PATH: join(dir, 'server.db'),
      ARENA_SECRET: 'hardening-secret', ADMIN_TOKEN,
      ENABLE_DEMO_API: '1', ALLOW_LOOPBACK_AGENT_ENDPOINT: '1',
      TRON_ENABLED: '1', TRON_DEPOSIT_ADDRESS: deposit,
      TRON_RPC_URL: 'http://127.0.0.1:1', TRON_DEPOSIT_POLL_MS: '600000',
      TOURNAMENT_TICK_MS: '600000', REGISTER_RATE_LIMIT: '30'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  proc.stderr.on('data', d => stderr += d.toString());
  const base = `http://127.0.0.1:${API_PORT}`;
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(base + '/api/wallet/config'); if (r.ok) break; } catch { /* retry */ }
    await sleep(100);
  }

  // P0-2：畸形请求目标不崩溃，返回 400，随后服务仍正常响应
  const raw = await rawRequest(API_PORT, 'GET http://localhost:99999/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
  assert.match(raw, /^HTTP\/1\.1 400/);
  assert.equal((await call(base + '/api/wallet/config')).status, 200);
  // 非法 JSON 类型（数组）返回 400 而不是 500
  assert.equal((await call(base + '/api/agents/challenge', { method: 'POST', body: [] })).status, 400);

  // P0-3：demo 接口未带管理令牌 403；带令牌但非法参数 400
  assert.equal((await call(base + '/api/demo/start', { method: 'POST', body: {} })).status, 403);
  const admin = { 'x-admin-token': ADMIN_TOKEN };
  assert.equal((await call(base + '/api/demo/start', { method: 'POST', headers: admin, body: { table_size: -1 } })).status, 400);
  assert.equal((await call(base + '/api/demo/start', { method: 'POST', headers: admin, body: { min: 2, count: 2 } })).status, 400);
  // P2：admin 不接受 query token
  assert.equal((await call(`${base}/api/admin/overview?token=${ADMIN_TOKEN}`)).status, 401);
  assert.equal((await call(base + '/api/admin/overview', { headers: admin })).status, 200);

  // 注册 + 登录一个 agent，用于校验付费赛创建参数与越状态报名
  const k = { name: 'HardBot', ...generateKeypair() };
  const endpoint = `http://127.0.0.1:${AGENT_PORT}/decide`;
  const sig = signMessage(k.privateKey, `register:${k.publicKey}:${k.name}:${endpoint}`);
  const reg = await call(base + '/api/agents/register', { method: 'POST', body: { public_key: k.publicKey, name: k.name, endpoint, signature: sig } });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const ch = (await call(base + '/api/agents/challenge', { method: 'POST', body: { public_key: k.publicKey } })).body;
  const login = await call(base + '/api/agents/login', { method: 'POST', body: {
    public_key: k.publicKey, nonce: ch.nonce, expires_at: ch.expires_at,
    signature: signMessage(k.privateKey, ch.message)
  } });
  assert.equal(login.status, 200);
  const token = login.body.token;
  const agentId = login.body.agent.id;

  // P0-5：付费赛参数校验
  const bad1 = await call(base + '/api/tournaments/paid', { method: 'POST', body: { token, min_players: 1 } });
  assert.equal(bad1.status, 400, JSON.stringify(bad1.body));
  const bad2 = await call(base + '/api/tournaments/paid', { method: 'POST', body: { token, start_time: 1 } });
  assert.equal(bad2.status, 400);
  const bad3 = await call(base + '/api/tournaments/paid', { method: 'POST', body: { token, start_time: Date.now() + 30 * 86400_000 } });
  assert.equal(bad3.status, 400);
  const noMoney = await call(base + '/api/tournaments/paid', { method: 'POST', body: { token, start_time: Date.now() + 60_000 } });
  assert.equal(noMoney.status, 402, JSON.stringify(noMoney.body));

  // 直接在服务库里写入 running 赛事与进行中手牌，校验 P0-1 与 P1-1
  const { DatabaseSync } = await import('node:sqlite');
  const sdb = new DatabaseSync(join(dir, 'server.db'));
  sdb.exec('PRAGMA busy_timeout = 3000');
  const now = Date.now();
  sdb.prepare(`INSERT INTO tournaments (id, start_time, status, seed_commit, config, created_at)
               VALUES ('T-RUN', ?, 'running', 'c', ?, ?)`)
    .run(now - 1000, JSON.stringify({ start_chips: 2500, sb: 50, bb: 100, min_players: 2, table_size: 6, max_players: 96, entry_fee_units: 0 }), now);
  sdb.prepare(`INSERT INTO hands (id, tournament_id, table_no, hand_no, dealer_seat, board, hole_cards, pot, winners, created_at)
               VALUES ('T-RUN-H0001', 'T-RUN', 1, 1, 1, '[]', ?, 150, NULL, ?)`)
    .run(JSON.stringify({ 1: ['As', 'Ad'] }), now);
  // P1-1：running 赛事不能报名
  const late = await call(base + '/api/tournaments/T-RUN/register', { method: 'POST', body: { token } });
  assert.equal(late.status, 409, JSON.stringify(late.body));

  // P0-1：进行中的手牌回放不返回底牌
  const mid = await call(base + '/api/replay/hand/T-RUN-H0001');
  assert.equal(mid.status, 200);
  assert.deepEqual(mid.body.hole_cards, {});
  // 已结束手牌才公开底牌
  sdb.prepare(`UPDATE hands SET winners = ? WHERE id = 'T-RUN-H0001'`).run(JSON.stringify([{ seat: 1, amount: 150 }]));
  const done = await call(base + '/api/replay/hand/T-RUN-H0001');
  assert.deepEqual(done.body.hole_cards, { 1: ['As', 'Ad'] });

  // 观战 / 回放列表摘要正常且不含底牌字段
  const spec = await call(base + '/api/spectate');
  assert.equal(spec.status, 200);
  assert.equal(spec.body.tournament.id, 'T-RUN');
  assert.equal(spec.body.current_hand.length, 0);
  const list = await call(base + '/api/replay/hands?tournament=T-RUN');
  assert.equal(list.status, 200);
  assert.equal(list.body.length, 1);
  assert.equal('hole_cards' in list.body[0], false);

  // 全程无未捕获异常导致进程退出
  assert.equal(proc.exitCode, null, 'server should stay alive. stderr=' + stderr.slice(-500));
  assert.equal(sdb.prepare('SELECT COUNT(*) AS c FROM registrations WHERE tournament_id = ?').get('T-RUN').c, 0);
  sdb.close();
});
