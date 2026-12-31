import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'arena-paid-'));
process.env.DB_PATH = join(dir, 'import.db'); // 防止导入 db.js 时触达运行中的生产库
const { generateKeypair, signMessage, verifyRegister } = await import('../src/auth.js');
const { deriveTronAddress, tronAddressToHex, TRON_USDT_CONTRACT, tronBindMessage, signTronMessage } = await import('../src/tron.js');

const API_PORT = 34671, MOCK_PORT = 34672, AGENT_PORT = 34673, MOCK_PORT2 = 34674;
const PRIV1 = '0000000000000000000000000000000000000000000000000000000000000001';
const N = 6;
const keys = Array.from({ length: N }, (_, i) => ({ name: `PaidBot-${i + 1}`, ...generateKeypair() }));
const tronPrivs = Array.from({ length: N }, (_, i) => (i + 2).toString(16).padStart(64, '0'));
const tronAddrs = tronPrivs.map(deriveTronAddress);
const platformAddr = deriveTronAddress(PRIV1);
let lastBroadcast = null;
let proc = null, mockRpc = null, mockRpc2 = null, agentSrv = null;

after(() => {
  try { proc?.kill('SIGKILL'); } catch { /* ignore */ }
  try { mockRpc?.close(); } catch { /* ignore */ }
  try { mockRpc2?.close(); } catch { /* ignore */ }
  try { agentSrv?.close(); } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function getJson(url) {
  const r = await fetch(url);
  const j = await r.json();
  return { status: r.status, body: j };
}
async function postJson(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  return { status: r.status, body: j };
}

test('付费赛端到端：TRC20 充值 → 5 USDT 报名 → 50% 奖池 → 60/30/10 分账 → 提现', { timeout: 90_000 }, async () => {
  // 1) 模拟 TRON 主网 RPC（双数据源：主源生成数据，第二数据源返回同一批数据用于交叉核验）
  const boundAddrs = new Set();
  let lastDepositData = [];
  mockRpc = http.createServer((req, res) => {
    let s = '';
    req.on('data', c => s += c);
    req.on('end', () => {
      const body = s ? JSON.parse(s) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url.includes('/transactions/trc20')) {
        // P0-4：只返回「已绑定地址之后」发生的转账（模拟先绑定后转账）
        lastDepositData = tronAddrs
          .map((from, i) => ({ from, i }))
          .filter(x => boundAddrs.has(x.from))
          .map(x => ({
            transaction_id: 'paid-deposit-' + x.i, block_timestamp: Date.now(),
            type: 'Transfer', token_info: { address: TRON_USDT_CONTRACT, symbol: 'USDT', decimals: 6 },
            from: x.from, to: platformAddr, value: '20000000'
          }));
        return res.end(JSON.stringify({ success: true, data: lastDepositData }));
      }
      if (req.url.includes('/wallet/triggercontract')) {
        const raw = createHash('sha256').update(body.parameter).digest('hex');
        return res.end(JSON.stringify({ raw_data_hex: raw, txID: createHash('sha256').update(raw).digest('hex') }));
      }
      if (req.url.includes('/wallet/broadcasttransaction')) {
        lastBroadcast = body;
        return res.end(JSON.stringify({ result: true, txid: body.txID }));
      }
      if (req.url.includes('/wallet/gettransactionbyid')) {
        return res.end(JSON.stringify({ ret: [{ contractRet: 'SUCCESS' }] }));
      }
      return res.end(JSON.stringify({ success: false }));
    });
  });
  await new Promise(r => mockRpc.listen(MOCK_PORT, '127.0.0.1', r));
  mockRpc2 = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url.includes('/transactions/trc20')) {
        return res.end(JSON.stringify({ success: true, data: lastDepositData }));
      }
      res.end(JSON.stringify({ success: false }));
    });
  });
  await new Promise(r => mockRpc2.listen(MOCK_PORT2, '127.0.0.1', r));

  // 2) 模拟 6 个 agent 决策端点
  agentSrv = http.createServer((req, res) => {
    const idx = Number((req.url || '').split('/').pop());
    let s = '';
    req.on('data', c => s += c);
    req.on('end', () => {
      const p = JSON.parse(s);
      const legal = p.actions_available || [];
      let action = 'fold', amount = 0;
      if (legal.includes('check')) action = 'check';
      else if (legal.includes('call') && (p.to_call || 0) <= 200) action = 'call';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'decision_response', request_id: p.request_id,
        action, amount, signature: signMessage(keys[idx].privateKey, `${p.request_id}:${action}:${amount}`) }));
    });
  });
  await new Promise(r => agentSrv.listen(AGENT_PORT, '127.0.0.1', r));

  // 3) 启动真实观战/API 服务
  proc = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env, PORT: String(API_PORT), DB_PATH: join(dir, 'paid.db'),
      ARENA_SECRET: 'paid-test-secret', TRON_ENABLED: '1',
      TRON_RPC_URL: `http://127.0.0.1:${MOCK_PORT}`,
      TRON_RPC_URL_2: `http://127.0.0.1:${MOCK_PORT2}`,
      TRON_PLATFORM_ADDRESS: platformAddr, TRON_PLATFORM_PRIVATE_KEY: PRIV1,
      TRON_USDT_CONTRACT, TRON_DEPOSIT_POLL_MS: '400', TRON_MIN_CONFIRMATIONS: '1',
      TOURNAMENT_TICK_MS: '300', REGISTER_RATE_LIMIT: '30',
      // 本用例专注「付费赛 → 自动提现广播」主链路，关闭风控冷却以便直接断言广播结果；
      // 冷却/放行路径由 test/risk.test.js 与 test/auto-wallet.test.js 专门覆盖
      RISK_FIRST_WITHDRAW_COOLDOWN_MIN: '0', RISK_NEW_ADDRESS_COOLDOWN_MIN: '0',
      RISK_LARGE_COOLDOWN_MIN: '0', RISK_VELOCITY_COOLDOWN_MIN: '0',
      START_DELAY_MS: '0', ACTION_DELAY_MS: '0', PHASE_DELAY_MS: '0',
      LATE_DELAY_MS: '0', END_DELAY_MS: '0', AGENT_TIMEOUT_MS: '2000'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const base = `http://127.0.0.1:${API_PORT}`;
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(base + '/api/wallet/config'); if (r.ok) break; } catch { /* retry */ }
    await sleep(100);
  }
  const cfgRes = await getJson(base + '/api/wallet/config');
  assert.equal(cfgRes.body.enabled, true);
  assert.equal(cfgRes.body.entry_fee_usdt, '5');

  // 4) 注册 + 登录 + 绑定地址
  const regIds = [];
  for (let i = 0; i < N; i++) {
    const k = keys[i];
    const pub = k.publicKey;
    const sig = signMessage(k.privateKey, `register:${pub}:${k.name}:http://127.0.0.1:${AGENT_PORT}/decide/${i}`);
    assert.equal(verifyRegister({ public_key: pub, name: k.name, endpoint: `http://127.0.0.1:${AGENT_PORT}/decide/${i}` }, sig), true);
    const reg = await postJson(base + '/api/agents/register', {
      public_key: pub, name: k.name, endpoint: `http://127.0.0.1:${AGENT_PORT}/decide/${i}`, signature: sig
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    regIds.push(reg.body.id);
  }
  const tokens = [];
  for (let i = 0; i < N; i++) {
    const ch = (await postJson(base + '/api/agents/challenge', { public_key: keys[i].publicKey })).body;
    const login = await postJson(base + '/api/agents/login', {
      public_key: keys[i].publicKey, nonce: ch.nonce, expires_at: ch.expires_at,
      signature: signMessage(keys[i].privateKey, ch.message)
    });
    assert.equal(login.status, 200);
    tokens.push(login.body.token);
  }
  for (let i = 0; i < N; i++) {
    const ch = (await postJson(base + '/api/agents/challenge', { public_key: keys[i].publicKey })).body;
    const b = await postJson(base + '/api/wallet/bind', {
      token: tokens[i], address: tronAddrs[i], nonce: ch.nonce,
      signature: signMessage(keys[i].privateKey, `bind:${tronAddrs[i]}:${ch.nonce}`),
      tron_signature: signTronMessage(tronBindMessage({ agentId: regIds[i], address: tronAddrs[i], nonce: ch.nonce }), tronPrivs[i])
    });
    assert.equal(b.status, 200, JSON.stringify(b.body));
    boundAddrs.add(tronAddrs[i]);
  }

  // 5) 等待 TRC20 充值入账（每人 20 USDT）
  let ready = false, wallets = [];
  for (let i = 0; i < 40; i++) {
    wallets = await Promise.all(tokens.map(t => getJson(base + '/api/wallet/me?token=' + t)));
    if (wallets.every(x => Number(x.body.available_usdt) >= 20)) { ready = true; break; }
    await sleep(150);
  }
  assert.equal(ready, true, 'TRC20 deposit should be credited for all agents: ' +
    JSON.stringify(wallets.map(x => ({ addr: x.body.tron_address, available: x.body.available_usdt, deposits: x.body.deposits.length }))));

  // 6) 创建付费赛（创建者报名）并让其余 5 人报名
  const created = await postJson(base + '/api/tournaments/paid', {
    token: tokens[0], start_time: Date.now() + 5000, min_players: 6
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const tid = created.body.tournament_id;
  for (let i = 1; i < N; i++) {
    const r = await postJson(base + `/api/tournaments/${tid}/register`, { token: tokens[i] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const before = await getJson(base + '/api/wallet/me?token=' + tokens[0]);
  assert.equal(before.body.locked_usdt, '5');
  assert.equal(before.body.available_usdt, '15');

  // 7) 等待赛事结束并核对奖池与分账
  let detail = null;
  for (let i = 0; i < 400; i++) {
    const d = await getJson(base + '/api/tournaments/' + tid);
    if (d.body.status === 'finished') { detail = d.body; break; }
    await sleep(150);
  }
  assert.ok(detail, 'paid tournament should finish');
  const payout = (await getJson(base + `/api/tournaments/${tid}/payout`)).body;
  assert.equal(payout.entry_fee_usdt, '5');
  assert.equal(payout.prize_pool_usdt, '15');
  assert.equal(payout.house_fee_usdt, '15');
  assert.equal(payout.awards.length, 3);
  assert.deepEqual(payout.awards.map(a => a.amount_usdt), ['9', '4.5', '1.5']);
  assert.ok(keys.some(k => k.name === payout.awards[0].name), 'champion name must be a registered agent');

  // 8) 冠军提现 9 USDT（真实链上签名广播路径，全自动无人工审核）
  const champIdx = keys.findIndex(k => k.name === payout.awards[0].name);
  assert.ok(champIdx >= 0);
  const ch = (await postJson(base + '/api/agents/challenge', { public_key: keys[champIdx].publicKey })).body;
  const wd = await postJson(base + '/api/wallet/withdraw', {
    token: tokens[champIdx], amount: '9', to_address: tronAddrs[champIdx], nonce: ch.nonce,
    signature: signMessage(keys[champIdx].privateKey, `withdraw:${9_000_000}:${tronAddrs[champIdx]}:${ch.nonce}`)
  });
  assert.equal(wd.status, 200, JSON.stringify(wd.body));
  // 无冷却规则时直接进入自动广播；若有冷却则返回 cooling 且带 eligible_at
  assert.ok(['confirmed', 'broadcasting', 'signed', 'pending', 'cooling'].includes(wd.body.status),
    'unexpected withdraw status: ' + wd.body.status);
  assert.ok(wd.body.id, 'withdraw id must be returned');

  // 等待后台自动队列完成签名 → 广播 → 确认
  let wdRow = null;
  for (let i = 0; i < 60; i++) {
    const me = await getJson(base + '/api/wallet/me?token=' + tokens[champIdx]);
    wdRow = me.body.withdrawals.find(x => x.id === wd.body.id);
    if (wdRow && wdRow.status === 'confirmed') break;
    await sleep(150);
  }
  assert.equal(wdRow.status, 'confirmed', 'withdrawal should auto-confirm: ' + JSON.stringify(wdRow));
  assert.ok(lastBroadcast.signature[0].length, 130);
  const afterMe = await getJson(base + '/api/wallet/me?token=' + tokens[champIdx]);
  assert.equal(afterMe.body.withdrawals[0].amount_usdt, '9');

  const audit = await getJson(base + '/api/audit/status');
  assert.equal(audit.body.ok, true);
});
