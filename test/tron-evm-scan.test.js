// EVM JSON-RPC 充值扫描（eth_getLogs）验证：
// 适用于 publicnode / TronGrid 等 full-node RPC；充值入账必须两个独立数据源返回一致的转入日志，
// 单源、冲突或数据源不可用时不入账（分别记为 unverified 待重试 / 扫描失败不推进游标）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'arena-evm-'));
process.env.DB_PATH = join(dir, 'evm.db');
const PRIV1 = '0000000000000000000000000000000000000000000000000000000000000011';
const PRIV2 = '0000000000000000000000000000000000000000000000000000000000000022';
const PRIV3 = '0000000000000000000000000000000000000000000000000000000000000033';

const db = await import('../src/db.js');
const tron = await import('../src/tron.js');

const depositAddr = tron.deriveTronAddress(PRIV1);
const agentAddr = tron.deriveTronAddress(PRIV2);
const lateAddr = tron.deriveTronAddress(PRIV3);
const depositHex = tron.tronAddressToHex(depositAddr);
const usdtHex = tron.tronAddressToHex(tron.TRON_USDT_CONTRACT);
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const URL1 = 'https://mock1.tron.local/jsonrpc';
const URL2 = 'https://mock2.tron.local/jsonrpc';

function mkCfg(extra = {}) {
  return {
    enabled: true, configured: true,
    rpcUrl: 'https://mock.tron.local',
    jsonRpcUrl: URL1, jsonRpcUrl2: URL2, jsonRpcUrls: [URL1, URL2],
    scanMode: 'evm',
    contract: tron.TRON_USDT_CONTRACT,
    depositAddress: depositAddr,
    platformAddress: depositAddr,
    platformPrivateKey: '',
    payoutMode: 'manual', autoPayout: false,
    minConfirmations: 19, feeLimit: 10_000_000, apiKey: '', pollMs: 60_000,
    ...extra
  };
}

let head = 1000;
let head2 = null;
let logs = [];
let overrides = {};   // url -> (baseLogs, from, to) => array
const down = new Set();
const rpcCalls = [];
// 让测试区块时间戳略晚于“绑定时间”，以模拟真实的“先绑定后转账”
const BLOCK_TS_BASE = Math.floor(Date.now() / 1000) - 2900;

function mkLog({ block, txid, logIndex = 0, from, amount }) {
  const fromHex = tron.tronAddressToHex(from);
  return {
    _block: block,
    address: '0x' + usdtHex,
    blockNumber: '0x' + block.toString(16),
    blockTimestamp: '0x' + Math.floor(BLOCK_TS_BASE + block * 3).toString(16),
    data: '0x' + BigInt(amount).toString(16).padStart(64, '0'),
    logIndex: '0x' + logIndex.toString(16),
    removed: false,
    topics: [
      TRANSFER_TOPIC,
      '0x' + fromHex.padStart(64, '0'),
      '0x' + depositHex.padStart(64, '0')
    ],
    transactionHash: '0x' + txid.padStart(64, '0')
  };
}

const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u !== URL1 && u !== URL2) throw new Error('unexpected url: ' + url);
  if (down.has(u)) throw new Error('source down: ' + u);
  const body = JSON.parse(opts.body);
  rpcCalls.push({ url: u, method: body.method });
  const respond = (result) => ({ ok: true, json: async () => ({ jsonrpc: '2.0', id: body.id, result }) });
  if (body.method === 'eth_blockNumber') {
    const h = (u === URL2 && head2 != null) ? head2 : head;
    return respond('0x' + h.toString(16));
  }
  if (body.method === 'eth_getLogs') {
    const f = body.params[0];
    assert.equal(f.address, '0x' + usdtHex, '应只查询 USDT 合约');
    assert.equal(f.topics[0], TRANSFER_TOPIC, '应按 Transfer 事件过滤');
    assert.equal(f.topics[2], '0x' + depositHex.padStart(64, '0'), '应按 to=充值地址 过滤');
    const from = parseInt(f.fromBlock, 16), to = parseInt(f.toBlock, 16);
    const base = logs
      .filter(l => l._block >= from && l._block <= to)
      .map(({ _block, ...rest }) => rest);
    const out = overrides[u] ? overrides[u](base, from, to) : base;
    return respond(out);
  }
  throw new Error('unexpected rpc method: ' + body.method);
};
after(() => {
  globalThis.fetch = originalFetch;
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('双数据源一致才入账：确认数、幂等、低于最低额、未绑定来源只留档不入账（P0-4）', async () => {
  const a = db.insertAgent({ public_key: 'pk-evm-1', name: 'EvmBot-1', endpoint: 'http://127.0.0.1:4911/1' });
  db.bindWalletAddress(a.id, agentAddr, 'b1', 's1');
  const b = db.insertAgent({ public_key: 'pk-evm-2', name: 'EvmBot-2', endpoint: 'http://127.0.0.1:4911/2' });

  logs = [
    mkLog({ block: 975, txid: 'aa'.repeat(32), logIndex: 5, from: agentAddr, amount: 12_000_000 }),
    // 低于最低充值额 1 USDT → below_min，不入账
    mkLog({ block: 975, txid: 'bb'.repeat(32), logIndex: 6, from: agentAddr, amount: 500_000 }),
    // 来源地址尚未绑定 → unmatched（只留档，永不补认领）
    mkLog({ block: 976, txid: 'cc'.repeat(32), logIndex: 0, from: lateAddr, amount: 6_000_000 }),
    // 未达到确认数（block 990 > confirmedHead 981）→ 本轮不应处理
    mkLog({ block: 990, txid: 'dd'.repeat(32), logIndex: 2, from: agentAddr, amount: 3_000_000 })
  ];

  // head=1000，确认数 19 → confirmedHead=981；首轮回看 20 个区块 → 从 962 开始扫
  const r1 = await tron.scanDeposits(mkCfg());
  assert.equal(r1.credited, 1);
  assert.equal(r1.unverified, 0);
  assert.equal(r1.scanned, 3); // 12 USDT + dust + unmatched
  assert.equal(db.getWallet(a.id).available, 12_000_000);
  assert.equal(db.getDeposit('aa'.repeat(32), 5).status, 'credited');
  assert.equal(db.getDeposit('bb'.repeat(32), 6).status, 'below_min');
  assert.equal(db.getDeposit('cc'.repeat(32), 0).status, 'unmatched');
  assert.equal(db.getDeposit('dd'.repeat(32), 2), undefined, '未确认区块不应被处理');
  // 游标持久化到 confirmedHead
  assert.equal(db.getChainState('evm_deposit_cursor:' + depositHex), '981');
  // 两个独立数据源都参与了查询
  for (const u of [URL1, URL2]) {
    assert.ok(rpcCalls.some(c => c.url === u && c.method === 'eth_getLogs'), '应同时查询两个数据源: ' + u);
  }

  // 幂等：同一高度重复扫描不会重复入账
  const r2 = await tron.scanDeposits(mkCfg());
  assert.equal(r2.scanned, 0);
  assert.equal(r2.credited, 0);
  assert.equal(db.getWallet(a.id).available, 12_000_000);

  // 链上推进：head=1015 → confirmedHead=996，block 990 的充值到账
  head = 1015;
  const r3 = await tron.scanDeposits(mkCfg());
  assert.equal(r3.credited, 1);
  assert.equal(db.getWallet(a.id).available, 15_000_000);
  assert.equal(db.getChainState('evm_deposit_cursor:' + depositHex), '996');

  // P0-4：b 事后才绑定来源地址 → 不补认领、不入账（unmatched 为终态）
  db.bindWalletAddress(b.id, lateAddr, 'b2', 's2');
  const r4 = await tron.scanDeposits(mkCfg());
  assert.equal(r4.credited, 0);
  assert.equal(db.getWallet(b.id).available, 0);
  assert.equal(db.getDeposit('cc'.repeat(32), 0).status, 'unmatched');
  assert.equal(db.getDeposit('cc'.repeat(32), 0).agent_id, 0);

  const r5 = await tron.scanDeposits(mkCfg());
  assert.equal(r5.credited, 0);
  assert.equal(db.getWallet(b.id).available, 0);
});

test('单一数据源伪造的充值不入账：记为 unverified，第二数据源补上后才入账', async () => {
  const a = db.getAgentByName('EvmBot-1');
  const txid = 'ee'.repeat(32);
  head = 1070; // confirmedHead = 1051
  logs = [mkLog({ block: 1020, txid, logIndex: 1, from: agentAddr, amount: 7_000_000 })];
  // 第二数据源暂时没有这笔转出（模拟单一 RPC 伪造 / 第二源尚未索引到）
  overrides[URL2] = () => [];

  const r1 = await tron.scanDeposits(mkCfg());
  assert.equal(r1.credited, 0);
  assert.equal(r1.unverified, 1);
  assert.equal(db.getWallet(a.id).available, 15_000_000, '单源日志不得入账');
  const dep = db.getDeposit(txid, 1);
  assert.equal(dep.status, 'unverified');
  assert.equal(dep.agent_id, 0);
  assert.equal(dep.block_number, 1020);
  assert.ok(db.listAdminNotifications(50).some(n => n.kind === 'deposit_unverified' && n.ref_id === txid),
    '应产生待核验管理通知');
  assert.equal(db.verifyAuditChain().ok, true);

  // 第二数据源随后返回一致的日志 → 重试核验通过后入账一次
  delete overrides[URL2];
  const r2 = await tron.scanDeposits(mkCfg());
  assert.equal(r2.credited, 1);
  assert.equal(db.getWallet(a.id).available, 22_000_000);
  assert.equal(db.getDeposit(txid, 1).status, 'credited');
  assert.equal(db.getDeposit(txid, 1).agent_id, a.id);

  const r3 = await tron.scanDeposits(mkCfg());
  assert.equal(r3.credited, 0);
  assert.equal(db.getWallet(a.id).available, 22_000_000);
});

test('两个数据源金额冲突：不入账，持续冲突期间保持 unverified；一致后才入账', async () => {
  const a = db.getAgentByName('EvmBot-1');
  const txid = 'ff'.repeat(32);
  head = 1140; // confirmedHead = 1121
  logs = [mkLog({ block: 1100, txid, logIndex: 2, from: agentAddr, amount: 8_000_000 })];
  overrides[URL2] = (base) => base.map(l => ({
    ...l, data: '0x' + BigInt(9_000_000).toString(16).padStart(64, '0')
  }));

  const r1 = await tron.scanDeposits(mkCfg());
  assert.equal(r1.credited, 0);
  assert.equal(r1.unverified, 1);
  assert.equal(db.getWallet(a.id).available, 22_000_000);
  assert.equal(db.getDeposit(txid, 2).status, 'unverified');

  // 下一轮仍然冲突：重试核验也不得入账
  const r2 = await tron.scanDeposits(mkCfg());
  assert.equal(r2.credited, 0);
  assert.equal(db.getWallet(a.id).available, 22_000_000);
  assert.equal(db.getDeposit(txid, 2).status, 'unverified');

  // 两源一致后：入账
  delete overrides[URL2];
  const r3 = await tron.scanDeposits(mkCfg());
  assert.equal(r3.credited, 1);
  assert.equal(db.getWallet(a.id).available, 30_000_000);
  assert.equal(db.getDeposit(txid, 2).status, 'credited');
});

test('第二数据源不可用：扫描报错、不推进游标、不入账；恢复后补齐', async () => {
  const a = db.getAgentByName('EvmBot-1');
  const txid = 'ab'.repeat(32);
  head = 1180; // confirmedHead = 1161
  logs = [mkLog({ block: 1150, txid, logIndex: 3, from: agentAddr, amount: 4_000_000 })];
  down.add(URL2);

  await assert.rejects(() => tron.scanDeposits(mkCfg()), /source down/);
  assert.equal(db.getWallet(a.id).available, 30_000_000);
  assert.equal(db.getDeposit(txid, 3), undefined);
  assert.equal(db.getChainState('evm_deposit_cursor:' + depositHex), '1121', '数据源故障时游标不得推进');

  down.delete(URL2);
  const r = await tron.scanDeposits(mkCfg());
  assert.equal(r.credited, 1);
  assert.equal(db.getWallet(a.id).available, 34_000_000);
  assert.equal(db.getChainState('evm_deposit_cursor:' + depositHex), '1161');

  // 头部高度取两源最小值：第二源落后时，未在其上确认的区块不处理
  const txid2 = 'cd'.repeat(32);
  head = 1210; head2 = 1180; // 取 min=1180 → confirmedHead=1161，cursor 已是 1161
  logs.push(mkLog({ block: 1170, txid: txid2, logIndex: 4, from: agentAddr, amount: 3_000_000 }));
  const rLag = await tron.scanDeposits(mkCfg());
  assert.equal(rLag.credited, 0);
  assert.equal(db.getDeposit(txid2, 4), undefined);
  assert.equal(db.getWallet(a.id).available, 34_000_000);

  head2 = null;
  const rCatch = await tron.scanDeposits(mkCfg());
  assert.equal(rCatch.credited, 1);
  assert.equal(db.getWallet(a.id).available, 37_000_000);
  assert.equal(db.getDeposit(txid2, 4).status, 'credited');
});

test('缺少第二数据源（或两个地址相同）时拒绝扫描', async () => {
  await assert.rejects(
    () => tron.scanDeposits(mkCfg({ jsonRpcUrl2: '', jsonRpcUrls: [URL1] })),
    /second chain data source not configured/);
  await assert.rejects(
    () => tron.scanDeposits(mkCfg({ jsonRpcUrl2: URL1, jsonRpcUrls: [URL1, URL1] })),
    /second chain data source not configured/);
  // REST 模式同样要求独立第二数据源
  await assert.rejects(
    () => tron.scanDeposits(mkCfg({ scanMode: 'rest', rpcUrl: 'https://rest1.local', rpcUrl2: '' })),
    /second chain data source not configured/);
  await assert.rejects(
    () => tron.scanDeposits(mkCfg({ scanMode: 'rest', rpcUrl: 'https://rest1.local', rpcUrl2: 'https://rest1.local/' })),
    /second chain data source not configured/);
  // 与旧测试兼容：不传 scanMode 时注明 evm 才走 EVM；此处显式 scanMode=evm
});

test('配置：TRON_JSONRPC_URL / TRON_JSONRPC_URL_2 组成双数据源', () => {
  const old = { ...process.env };
  const keys = ['TRON_ENABLED', 'TRON_DEPOSIT_ADDRESS', 'TRON_JSONRPC_URL', 'TRON_JSONRPC_URL_2', 'TRON_RPC_URL', 'TRON_RPC_URL_2', 'TRON_SCAN_MODE'];
  try {
    process.env.TRON_ENABLED = '1';
    process.env.TRON_DEPOSIT_ADDRESS = depositAddr;
    process.env.TRON_JSONRPC_URL = 'https://tron-rpc.publicnode.com/jsonrpc';
    process.env.TRON_JSONRPC_URL_2 = 'https://api.trongrid.io/jsonrpc';
    process.env.TRON_RPC_URL_2 = 'https://api.trongrid.io';
    for (const k of ['TRON_SCAN_MODE', 'TRON_RPC_URL']) delete process.env[k];
    const c = tron.tronConfig();
    assert.equal(c.scanMode, 'evm');
    assert.equal(c.jsonRpcUrl, 'https://tron-rpc.publicnode.com/jsonrpc');
    assert.equal(c.jsonRpcUrl2, 'https://api.trongrid.io/jsonrpc');
    assert.deepEqual(c.jsonRpcUrls, ['https://tron-rpc.publicnode.com/jsonrpc', 'https://api.trongrid.io/jsonrpc']);
    assert.equal(c.rpcUrl2, 'https://api.trongrid.io');
    assert.equal(c.configured, true);
    // 显式指定 rest 可覆盖
    process.env.TRON_SCAN_MODE = 'rest';
    assert.equal(tron.tronConfig().scanMode, 'rest');
    // 未配置第二源时列表只有一个（扫描会拒绝，不静默信任单源）
    delete process.env.TRON_JSONRPC_URL_2;
    delete process.env.TRON_SCAN_MODE;
    assert.deepEqual(tron.tronConfig().jsonRpcUrls, ['https://tron-rpc.publicnode.com/jsonrpc']);
  } finally {
    for (const k of keys) {
      if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k];
    }
  }
});
