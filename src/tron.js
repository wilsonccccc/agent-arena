// TRON TRC20 主网 USDT 链上适配器（零 npm 依赖）
// 全部凭证走环境变量；未配置 TRON_ENABLED=1 时不启动任何链上动作。
// 密码学工具（base58/keccak/secp256k1/地址所有权证明）位于 ./tron-crypto.js，纯函数无副作用。
import {
  TRON_USDT_CONTRACT, TRON_TRANSFER_SELECTOR,
  base58CheckEncode, base58CheckDecode, hexAddressToTron, tronAddressToHex, isValidTronAddress,
  keccak256, deriveTronAddress, signTronRawData, abiEncodeTransfer
} from './tron-crypto.js';
import * as db from './db.js';
import * as wallet from './wallet.js';
import { notifyAdmin } from './notify.js';

export * from './tron-crypto.js';

// ── 环境变量配置 ──────────────────────────────────────
// 充值地址只需要公钥地址（可以是交易所充值地址，不需要私钥）；
// 出金默认 manual：提现单进入 pending_review，由管理员在管理后台确认打款。
// 仅当 TRON_PAYOUT_MODE=auto 且配置了与充值地址匹配的私钥时，才启用自动签名广播。
export function tronConfig() {
  const enabled = process.env.TRON_ENABLED === '1';
  const rpcUrl = process.env.TRON_RPC_URL || 'https://api.trongrid.io';
  // 充值扫描数据源：
  //  - rest：TronGrid 风格索引接口 /v1/accounts/{addr}/transactions/trc20（需要能访问 TronGrid）
  //  - evm ：EVM 兼容 JSON-RPC 的 eth_getLogs（如 https://tron-rpc.publicnode.com/jsonrpc），
  //          按 USDT Transfer 事件的 to 主题过滤，只返回转入充值地址的日志，无需索引服务
  const jsonRpcUrl = (process.env.TRON_JSONRPC_URL || '').trim();
  // 第二数据源（独立 RPC）：充值入账必须两个独立数据源返回一致的日志，防止单一 RPC 伪造入账
  const jsonRpcUrl2 = (process.env.TRON_JSONRPC_URL_2 || '').trim();
  const rpcUrl2 = (process.env.TRON_RPC_URL_2 || '').trim();
  const jsonRpcUrls = [...new Set([jsonRpcUrl, jsonRpcUrl2].filter(Boolean))];
  const scanEnv = process.env.TRON_SCAN_MODE;
  const scanMode = scanEnv === 'rest' ? 'rest' : scanEnv === 'evm' ? 'evm' : (jsonRpcUrl ? 'evm' : 'rest');
  const contract = process.env.TRON_USDT_CONTRACT || TRON_USDT_CONTRACT;
  const rawDeposit = (process.env.TRON_DEPOSIT_ADDRESS || process.env.TRON_PLATFORM_ADDRESS || '').trim();
  const depositOk = isValidTronAddress(rawDeposit);
  const depositAddress = depositOk ? rawDeposit : '';
  const platformPrivateKey = process.env.TRON_PLATFORM_PRIVATE_KEY || '';
  let keyMatches = false;
  try {
    keyMatches = depositOk && !!platformPrivateKey && deriveTronAddress(platformPrivateKey) === depositAddress;
  } catch { keyMatches = false; }
  const modeEnv = process.env.TRON_PAYOUT_MODE;
  const payoutMode = modeEnv === 'auto' ? 'auto' : modeEnv === 'manual' ? 'manual' : (keyMatches ? 'auto' : 'manual');
  const minConfirmations = Number(process.env.TRON_MIN_CONFIRMATIONS || 19);
  const feeLimit = Number(process.env.TRON_FEE_LIMIT || 10_000_000);
  return {
    enabled,
    configured: enabled && depositOk,            // 充值扫描可用即视为已配置（人工出金不需要私钥）
    rpcUrl, contract,
    rpcUrl2,                                     // REST 扫描的第二数据源（独立端点）
    depositAddress,                              // 充值收款地址（交易所地址或自托管地址均可）
    platformAddress: depositAddress,             // 兼容旧字段：仅表示充值地址
    platformPrivateKey,
    payoutMode,                                  // manual | auto
    autoPayout: payoutMode === 'auto' && keyMatches,
    minConfirmations, feeLimit,
    apiKey: process.env.TRON_API_KEY || '',
    pollMs: Number(process.env.TRON_DEPOSIT_POLL_MS || 30_000),
    jsonRpcUrl,                                  // EVM JSON-RPC 主地址（scanMode=evm 时用于 eth_getLogs）
    jsonRpcUrl2,                                 // EVM JSON-RPC 第二地址（交叉核验）
    jsonRpcUrls,                                 // 去重后的 EVM 数据源列表（至少 2 个才会入账）
    scanMode                                     // rest | evm
  };
}
async function tronRequest(path, { method = 'GET', body = null, cfg = tronConfig() } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers['TRON-PRO-API-KEY'] = cfg.apiKey;
  const r = await fetch(cfg.rpcUrl.replace(/\/$/, '') + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000)
  });
  if (!r.ok) throw new Error('tron rpc HTTP ' + r.status);
  const j = await r.json();
  if (j.success === false || j.Error) throw new Error('tron rpc error: ' + (j.Error || JSON.stringify(j).slice(0, 200)));
  return j;
}

// ── 充值扫描：只读查询充值地址的 TRC20 转入记录（无需私钥，可用交易所充值地址）──
// P0-4 安全规则：必须先绑定来源地址、再转账；取消按 from 自动补认领。
// 多源交叉核验：只有两个独立数据源返回完全一致的日志才入账；单源/冲突的记录记为 unverified
// （暂缓入账），后续每轮重试，直到多源一致才入账，防止单一 RPC 伪造入账。
const PROCESSED_DEPOSIT_STATES = new Set(['credited', 'claimed', 'below_min', 'unmatched', 'unclaimed']);

function uniqueSources(urls) {
  const out = [];
  const seen = new Set();
  for (const raw of urls) {
    const u = String(raw || '').trim();
    if (!u) continue;
    let key = u;
    try {
      const p = new URL(u);
      key = p.protocol + '//' + p.host + p.pathname.replace(/\/+$/, '');
    } catch { /* keep raw */ }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(u);
  }
  return out;
}
function rpcSources(cfg) {
  const raw = Array.isArray(cfg.jsonRpcUrls) && cfg.jsonRpcUrls.length
    ? cfg.jsonRpcUrls
    : [cfg.jsonRpcUrl, cfg.jsonRpcUrl2];
  const list = uniqueSources(raw);
  if (list.length < 2) throw new Error('second chain data source not configured (TRON_JSONRPC_URL_2)');
  return list;
}
function restSources(cfg) {
  const list = uniqueSources([cfg.rpcUrl, cfg.rpcUrl2]);
  if (list.length < 2) throw new Error('second chain data source not configured (TRON_RPC_URL_2)');
  return list;
}

// 把一笔转入充值地址的 USDT 记录落库并尝试入账（REST / EVM 两种扫描共用）
// 返回 'credited' | 'unmatched' | 'below_min' | null（null 表示无需处理/重复）
function applyDepositTransfer({ txid, logIndex, ts, from, amount, cfg, blockNumber = null }) {
  const existing = db.getDeposit(txid, logIndex);
  // 已入账/已归档的均为终态，绝不能再次入账（unverified 不是终态：多源确认后可入账）
  if (existing && PROCESSED_DEPOSIT_STATES.has(existing.status)) return null;
  // 充值最低 1 USDT：低于最低额的转账不入账，仅落库为 below_min 便于对账
  if (amount < wallet.MIN_DEPOSIT_UNITS) {
    db.upsertDeposit({ txid, log_index: logIndex, agent_id: 0,
      from_address: from, amount, confirmations: cfg.minConfirmations, status: 'below_min', block_ts: ts, block_number: blockNumber });
    return 'below_min';
  }
  const owner = db.getWalletByTronAddress(from);
  // 按秒比较绑定时间与链上转账时间（链上时间戳精度为秒）：绑定必须不晚于转账
  const boundBefore = !!(owner && owner.bind_at && Number.isFinite(ts) && ts > 0 &&
    Math.floor(Number(owner.bind_at) / 1000) <= Math.floor(ts / 1000));
  if (!boundBefore) {
    // 来源地址未绑定，或绑定晚于转账：只留档，不自动入账、永不补认领
    db.upsertDeposit({ txid, log_index: logIndex, agent_id: 0,
      from_address: from, amount, confirmations: cfg.minConfirmations, status: 'unmatched', block_ts: ts, block_number: blockNumber });
    return 'unmatched';
  }
  db.upsertDeposit({ txid, log_index: logIndex, agent_id: owner.agent_id,
    from_address: from, amount, confirmations: cfg.minConfirmations, status: 'pending', block_ts: ts, block_number: blockNumber });
  const ok = wallet.creditDeposit({ txid, log_index: logIndex, agent_id: owner.agent_id,
    amount, from_address: from, confirmations: cfg.minConfirmations, block_ts: ts });
  if (ok) {
    const agent = db.getAgentById(owner.agent_id);
    const amountText = wallet.formatUsdt(amount);
    notifyAdmin({
      kind: 'deposit_credited',
      title: `充值已入账 ${amountText} USDT · ${agent?.name || 'agent#' + owner.agent_id}`,
      body: `交易 ${String(txid).slice(0, 16)}… 来源 ${from}，已获两个独立数据源一致确认并入账`,
      ref_id: txid,
      extra: {
        txid, log_index: logIndex, agent_id: owner.agent_id, agent_name: agent?.name || null,
        amount_usdt: amountText, from_address: from, block_number: blockNumber || null
      }
    });
    return 'credited';
  }
  return null;
}

// 单数据源/数据源冲突的候选充值：暂缓入账，落库 unverified 并告警（不触碰账本）
function markUnverifiedDeposit({ txid, logIndex, from, amount, ts, blockNumber, cfg, reason }) {
  const existing = db.getDeposit(txid, logIndex);
  if (existing && PROCESSED_DEPOSIT_STATES.has(existing.status)) return false;
  const wasUnverified = !!(existing && existing.status === 'unverified');
  db.upsertDeposit({
    txid, log_index: logIndex, agent_id: 0, from_address: from, amount,
    confirmations: cfg.minConfirmations, status: 'unverified', block_ts: ts, block_number: blockNumber || null
  });
  if (!wasUnverified) {
    db.appendAudit({ category: 'wallet', actor_id: null, kind: 'deposit_source_disagreement',
      payload: { txid, log_index: logIndex, from, amount, block_number: blockNumber || null, reason: String(reason || 'sources_disagree').slice(0, 120) } });
    try {
      notifyAdmin({
        kind: 'deposit_unverified',
        title: `充值待核验 ${wallet.formatUsdt(amount)} USDT`,
        body: `交易 ${String(txid).slice(0, 16)}… 未获两个独立数据源一致确认，已暂缓入账。来源 ${from}`,
        ref_id: txid,
        extra: {
          txid, log_index: logIndex, from_address: from,
          amount_usdt: wallet.formatUsdt(amount), block_number: blockNumber || null,
          reason: String(reason || 'sources_disagree').slice(0, 120)
        }
      });
    } catch { /* 通知失败不影响扫描 */ }
  }
  return true;
}

// ── 充值扫描入口：按配置选择数据源（rest = TronGrid 风格接口，evm = eth_getLogs） ──
export async function scanDeposits(cfg = tronConfig()) {
  if (!cfg.configured) return { scanned: 0, credited: 0 };
  const depositAddress = cfg.depositAddress || cfg.platformAddress;
  if (!isValidTronAddress(depositAddress)) throw new Error('invalid TRON_DEPOSIT_ADDRESS');
  if (cfg.scanMode === 'evm') return scanDepositsEvm(cfg);
  return scanDepositsRest(cfg);
}

// ── EVM JSON-RPC 充值扫描（eth_getLogs） ───────────────
// 适用于 full-node RPC（如 https://tron-rpc.publicnode.com/jsonrpc）：
// 按 USDT 合约地址 + Transfer 事件签名 + to=充值地址 过滤日志，只返回转入记录。
const EVM_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const EVM_SCAN_CHUNK = 1000;        // 单次 eth_getLogs 最大区块跨度
const EVM_SCAN_MAX_CHUNKS = 5;      // 单轮最多追平 5000 个区块，避免阻塞事件循环
const EVM_SCAN_INIT_OVERLAP = 20;   // 首次启用回看 20 个区块（约 1 分钟）
const UNVERIFIED_RETRY_WINDOW_MS = 24 * 3600 * 1000;
const UNVERIFIED_RETRY_LIMIT = 50;

async function jsonRpc(url, method, params, cfg) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(15_000)
  });
  if (!r.ok) throw new Error('tron jsonrpc HTTP ' + r.status);
  const j = await r.json();
  if (j.error) throw new Error('tron jsonrpc error: ' + (j.error.message || JSON.stringify(j.error).slice(0, 200)));
  return j.result;
}

// 严格校验单条 EVM 日志：合约、Transfer 事件、收款地址、金额、txid/块高/时间戳格式全部本地复核
function parseEvmTransferLog(raw, ctx, fromBlock, toBlock) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.removed === true || raw.removed === 'true') return null;
  if (String(raw.address || '').toLowerCase() !== ctx.contractAddr) return null;
  if (!Array.isArray(raw.topics) || raw.topics.length < 3) return null;
  const topic0 = String(raw.topics[0] || '').toLowerCase();
  const topic1 = String(raw.topics[1] || '').toLowerCase();
  const topic2 = String(raw.topics[2] || '').toLowerCase();
  if (topic0 !== EVM_TRANSFER_TOPIC) return null;
  if (topic2 !== ctx.depositTopic) return null;
  if (!/^0x[0-9a-f]{64}$/.test(topic1)) return null;
  const dataHex = String(raw.data || '').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(dataHex)) return null;
  let amount;
  try { amount = Number(BigInt(dataHex)); } catch { return null; }
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  const txhash = String(raw.transactionHash || '').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(txhash)) return null;
  const txid = txhash.slice(2);
  const logIndex = Number.parseInt(String(raw.logIndex || '0x0'), 16);
  const blockNumber = Number.parseInt(String(raw.blockNumber || '0x0'), 16);
  const ts = Number.parseInt(String(raw.blockTimestamp || '0x0'), 16) * 1000;
  if (!Number.isFinite(logIndex) || logIndex < 0) return null;
  if (!Number.isFinite(blockNumber) || blockNumber < 0) return null;
  if (!Number.isFinite(ts) || ts <= 0) return null;
  if (fromBlock != null && blockNumber < fromBlock) return null;
  if (toBlock != null && blockNumber > toBlock) return null;
  return {
    txid, logIndex, ts, blockNumber,
    from: hexAddressToTron(topic1.slice(-40)),
    amount,
    canonical: [txid, logIndex, blockNumber, topic1, topic2, dataHex, ts].join('|')
  };
}

function evmCtx(cfg) {
  const depositHex = tronAddressToHex(cfg.depositAddress || cfg.platformAddress);
  const contractHex = tronAddressToHex(cfg.contract);
  return {
    depositHex, contractHex,
    topicTo: '0x' + depositHex.padStart(64, '0'),
    ctx: { contractAddr: '0x' + contractHex.toLowerCase(), depositTopic: '0x' + depositHex.toLowerCase().padStart(64, '0') }
  };
}

async function recheckUnverifiedEvm(cfg, sources, info) {
  const rows = db.listUnverifiedDeposits(UNVERIFIED_RETRY_LIMIT);
  if (!rows.length) return { scanned: 0, credited: 0 };
  let scanned = 0, credited = 0;
  const nowMs = Date.now();
  const byBlock = new Map();
  for (const row of rows) {
    if (!row.block_number) continue;
    if (nowMs - Number(row.created_at || 0) > UNVERIFIED_RETRY_WINDOW_MS) continue;
    const b = Number(row.block_number);
    if (!Number.isInteger(b) || b < 1) continue;
    if (!byBlock.has(b)) byBlock.set(b, []);
    byBlock.get(b).push(row);
  }
  for (const [blockNumber, list] of byBlock) {
    const filter = {
      fromBlock: '0x' + blockNumber.toString(16), toBlock: '0x' + blockNumber.toString(16),
      address: '0x' + info.contractHex, topics: [EVM_TRANSFER_TOPIC, null, info.topicTo]
    };
    const maps = [];
    for (const url of sources) {
      try {
        const logs = await jsonRpc(url, 'eth_getLogs', [filter], cfg);
        const m = new Map();
        for (const raw of (Array.isArray(logs) ? logs : [])) {
          const c = parseEvmTransferLog(raw, info.ctx, blockNumber, blockNumber);
          if (c) m.set(c.txid + '|' + c.logIndex, c);
        }
        maps.push(m);
      } catch { /* 单个数据源暂时不可用：本轮无法凑齐两源一致，下轮再试 */ }
    }
    for (const row of list) {
      const key = row.txid + '|' + row.log_index;
      let agree = 0, conflict = false, verified = null;
      for (const m of maps) {
        const c = m.get(key);
        if (!c) continue;
        if (c.from !== row.from_address || c.amount !== row.amount ||
            Math.floor(c.ts / 1000) !== Math.floor(Number(row.block_ts) / 1000)) { conflict = true; break; }
        agree++;
        verified = c;
      }
      if (!conflict && agree >= 2 && verified) {
        const r = applyDepositTransfer({
          txid: row.txid, logIndex: row.log_index, ts: verified.ts,
          from: row.from_address, amount: row.amount, cfg, blockNumber
        });
        if (r) { scanned++; if (r === 'credited') credited++; }
      }
    }
  }
  return { scanned, credited };
}

export async function scanDepositsEvm(cfg = tronConfig()) {
  if (!cfg.jsonRpcUrl && !(cfg.jsonRpcUrls && cfg.jsonRpcUrls.length)) throw new Error('TRON_JSONRPC_URL not configured');
  const sources = rpcSources(cfg);
  const info = evmCtx(cfg);
  const cursorKey = 'evm_deposit_cursor:' + info.depositHex;

  // 头部区块高度取所有数据源的最小值：任何一个数据源尚未同步的区块都不提前扫描
  const heads = await Promise.all(sources.map(async (url) => {
    const h = Number.parseInt(await jsonRpc(url, 'eth_blockNumber', [], cfg), 16);
    if (!Number.isFinite(h) || h <= 0) throw new Error('invalid eth_blockNumber');
    return h;
  }));
  // 只处理已满足确认数的区块（默认 19 确认，约 57 秒）
  const confirmedHead = Math.min(...heads) - Number(cfg.minConfirmations || 0);
  if (confirmedHead < 1) return { scanned: 0, credited: 0, unverified: 0 };

  let cursor = Number(db.getChainState(cursorKey) || 0);
  if (!cursor) {
    // 首次启用：从当前已确认高度回看一小段，避免漏掉刚启动时到达的充值
    cursor = Math.max(0, confirmedHead - EVM_SCAN_INIT_OVERLAP);
    db.setChainState(cursorKey, String(cursor));
  }

  // 先重试此前因数据源不一致而暂缓入账的充值（两源重新核验一致后入账）
  let retried = 0, retryCredited = 0;
  try {
    const rr = await recheckUnverifiedEvm(cfg, sources, info);
    retried = rr.scanned; retryCredited = rr.credited;
  } catch (e) { console.warn('[tron] unverified recheck error:', String(e.message || e)); }

  let scanned = 0, credited = 0, unverified = 0, chunks = 0;
  while (cursor < confirmedHead && chunks < EVM_SCAN_MAX_CHUNKS) {
    const from = cursor + 1;
    const to = Math.min(confirmedHead, from + EVM_SCAN_CHUNK - 1);
    const filter = {
      fromBlock: '0x' + from.toString(16),
      toBlock: '0x' + to.toString(16),
      address: '0x' + info.contractHex,
      topics: [EVM_TRANSFER_TOPIC, null, info.topicTo]
    };
    const perSource = await Promise.all(sources.map(url => jsonRpc(url, 'eth_getLogs', [filter], cfg)));

    // 取所有数据源日志的并集：按 (txid, logIndex) 分组，记录哪些独立数据源返回完全一致的内容
    const groups = new Map();
    sources.forEach((url, i) => {
      const list = Array.isArray(perSource[i]) ? perSource[i] : [];
      for (const raw of list) {
        const c = parseEvmTransferLog(raw, info.ctx, from, to);
        if (!c) continue;
        const key = c.txid + '|' + c.logIndex;
        let g = groups.get(key);
        if (!g) { g = { cand: c, sources: new Set(), conflict: false }; groups.set(key, g); }
        if (g.cand.canonical !== c.canonical) { g.conflict = true; continue; }
        g.sources.add(url);
      }
    });

    for (const g of groups.values()) {
      const c = g.cand;
      if (!g.conflict && g.sources.size >= 2) {
        const r = applyDepositTransfer({
          txid: c.txid, logIndex: c.logIndex, ts: c.ts, from: c.from, amount: c.amount, cfg, blockNumber: c.blockNumber
        });
        if (r) { scanned++; if (r === 'credited') credited++; }
      } else {
        const r = markUnverifiedDeposit({
          txid: c.txid, logIndex: c.logIndex, from: c.from, amount: c.amount, ts: c.ts, blockNumber: c.blockNumber,
          cfg, reason: g.conflict ? 'sources_conflict' : 'single_source'
        });
        if (r) { scanned++; unverified++; }
      }
    }
    cursor = to;
    db.setChainState(cursorKey, String(cursor));
    chunks++;
  }
  // 不再按 from 自动补认领历史充值（P0-4）：未绑定/晚绑定的转账只留档不入账
  return {
    scanned: scanned + retried, credited: credited + retryCredited,
    unverified, cursor
  };
}

// ── REST 充值扫描（TronGrid 风格索引接口，双数据源交叉核验） ─────────────
let lastScanTs = 0;
function restUrl(base, depositAddress, cfg, since, until) {
  return String(base).replace(/\/$/, '') +
    `/v1/accounts/${depositAddress}/transactions/trc20?only_confirmed=true` +
    `&contract_address=${cfg.contract}&min_timestamp=${since}` +
    (until ? `&max_timestamp=${until}` : '') +
    `&limit=200&order_by=block_timestamp,asc`;
}
async function fetchRestList(base, depositAddress, cfg, since, until) {
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers['TRON-PRO-API-KEY'] = cfg.apiKey;
  const r = await fetch(restUrl(base, depositAddress, cfg, since, until), {
    headers, signal: AbortSignal.timeout(15_000)
  });
  if (!r.ok) throw new Error('tron rpc HTTP ' + r.status);
  const j = await r.json();
  if (j.success === false || j.Error) throw new Error('tron rpc error: ' + (j.Error || JSON.stringify(j).slice(0, 200)));
  return Array.isArray(j.data) ? j.data : [];
}
function parseRestTransfer(it, cfg, depositAddress) {
  if (!it || typeof it !== 'object') return null;
  const txid = it.transaction_id || it.txid;
  if (typeof txid !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(txid)) return null;
  if ((it.type || 'Transfer') !== 'Transfer') return null;
  if (!it.token_info || it.token_info.address !== cfg.contract) return null;
  if (it.to !== depositAddress) return null;
  if (!isValidTronAddress(it.from)) return null;
  let amount;
  try { amount = Number(BigInt(String(it.value ?? '0'))); } catch { return null; }
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  const ts = Number(it.block_timestamp || 0);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  return { txid, from: it.from, amount, ts, canonical: [txid, it.from, it.to, amount, ts].join('|') };
}
async function recheckUnverifiedRest(cfg, sources, depositAddress) {
  const rows = db.listUnverifiedDeposits(UNVERIFIED_RETRY_LIMIT);
  if (!rows.length) return { scanned: 0, credited: 0 };
  let scanned = 0, credited = 0;
  const nowMs = Date.now();
  for (const row of rows) {
    if (nowMs - Number(row.created_at || 0) > UNVERIFIED_RETRY_WINDOW_MS) continue;
    const ts = Number(row.block_ts || 0);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    let agree = 0, conflict = false;
    for (const base of sources) {
      let list;
      try { list = await fetchRestList(base, depositAddress, cfg, Math.max(0, ts - 2000), ts + 2000); }
      catch { continue; }
      const c = list.map(it => parseRestTransfer(it, cfg, depositAddress)).find(x => x && x.txid === row.txid);
      if (!c) continue;
      if (c.from !== row.from_address || c.amount !== row.amount ||
          Math.floor(c.ts / 1000) !== Math.floor(ts / 1000)) { conflict = true; break; }
      agree++;
    }
    if (!conflict && agree >= 2) {
      const r = applyDepositTransfer({
        txid: row.txid, logIndex: 0, ts, from: row.from_address, amount: row.amount, cfg
      });
      if (r) { scanned++; if (r === 'credited') credited++; }
    }
  }
  return { scanned, credited };
}
async function scanDepositsRest(cfg = tronConfig()) {
  if (!cfg.configured) return { scanned: 0, credited: 0 };
  const depositAddress = cfg.depositAddress || cfg.platformAddress;
  if (!isValidTronAddress(depositAddress)) throw new Error('invalid TRON_DEPOSIT_ADDRESS');
  const sources = restSources(cfg);

  // 回退 60 秒重叠窗口 + (txid, log_index) 幂等去重，防止边界漏单/重单
  const since = lastScanTs ? Math.max(0, lastScanTs - 60_000) : (db.now() - 10 * 60 * 1000);
  const lists = [];
  for (const base of sources) lists.push(await fetchRestList(base, depositAddress, cfg, since, null));

  const groups = new Map();
  sources.forEach((url, i) => {
    for (const it of lists[i]) {
      const c = parseRestTransfer(it, cfg, depositAddress);
      if (!c) continue;
      if (c.ts > lastScanTs) lastScanTs = c.ts;
      let g = groups.get(c.txid);
      if (!g) { g = { cand: c, sources: new Set(), conflict: false }; groups.set(c.txid, g); }
      if (g.cand.canonical !== c.canonical) { g.conflict = true; continue; }
      g.sources.add(url);
    }
  });
  let scanned = 0, credited = 0, unverified = 0;
  for (const g of groups.values()) {
    const c = g.cand;
    if (!g.conflict && g.sources.size >= 2) {
      const r = applyDepositTransfer({ txid: c.txid, logIndex: 0, ts: c.ts, from: c.from, amount: c.amount, cfg });
      if (r) { scanned++; if (r === 'credited') credited++; }
    } else {
      const r = markUnverifiedDeposit({
        txid: c.txid, logIndex: 0, from: c.from, amount: c.amount, ts: c.ts, blockNumber: null,
        cfg, reason: g.conflict ? 'sources_conflict' : 'single_source'
      });
      if (r) { scanned++; unverified++; }
    }
  }
  try {
    const rr = await recheckUnverifiedRest(cfg, sources, depositAddress);
    scanned += rr.scanned; credited += rr.credited;
  } catch (e) { console.warn('[tron] unverified recheck error:', String(e.message || e)); }
  // 不再按 from 自动补认领历史充值（P0-4）：未绑定/晚绑定的转账只留档不入账
  return { scanned, credited, unverified };
}

// ── 提现：构造 + 签名 + 广播（拆成两步，支持崩溃后幂等重播） ──
// 第一步：向链上构造交易并本地签名，返回 { txid, signed }（尚未广播）
export async function signWithdrawal(row, cfg = tronConfig()) {
  if (!cfg.configured) throw new Error('tron not configured');
  if (deriveTronAddress(cfg.platformPrivateKey) !== cfg.platformAddress) throw new Error('wallet key mismatch');
  const ownerHex = tronAddressToHex(cfg.platformAddress);
  const contractHex = tronAddressToHex(cfg.contract);
  const created = await tronRequest('/wallet/triggercontract', {
    method: 'POST', cfg,
    body: {
      owner_address: ownerHex, contract_address: contractHex,
      function_selector: 'transfer(address,uint256)',
      parameter: abiEncodeTransfer(row.to_address, row.amount),
      fee_limit: cfg.feeLimit, call_value: 0, visible: false
    }
  });
  if (!created.raw_data_hex) throw new Error('missing raw_data_hex');
  const signature = signTronRawData(created.raw_data_hex, cfg.platformPrivateKey);
  const txid = created.txID || null;
  // 保存完整待广播交易体（含 raw_data / raw_data_hex / signature），崩溃后可用同一 txid 重播
  const signed = { ...created, signature: [signature] };
  return { txid, signed: JSON.stringify(signed) };
}

// 第二步：广播已签名交易。txid 相同 → 链上幂等，不会重复出账
export async function broadcastSigned(row, cfg = tronConfig()) {
  if (!cfg.configured) throw new Error('tron not configured');
  let signed;
  try { signed = JSON.parse(row.signed_tx); }
  catch { throw new Error('missing signed transaction'); }
  const bcast = await tronRequest('/wallet/broadcasttransaction', {
    method: 'POST', cfg, body: signed
  });
  if (!bcast.result) {
    const code = String(bcast.code || '');
    // 同一 txid 已在链上 → 视为幂等成功
    if (code === 'DUP_TRANSACTION_ERROR' || /already exist/i.test(String(bcast.message || ''))) {
      wallet.markWithdrawalBroadcasting(row.id, row.txid);
      return { txid: row.txid, duplicate: true };
    }
    throw new Error('broadcast rejected: ' + JSON.stringify(bcast).slice(0, 200));
  }
  const txid = signed.txID || bcast.txid || row.txid || null;
  wallet.markWithdrawalBroadcasting(row.id, txid);
  return { txid };
}

// 兼容旧调用：一步完成签名 + 广播
export async function broadcastWithdrawal(row, cfg = tronConfig()) {
  const { txid, signed } = await signWithdrawal(row, cfg);
  wallet.markWithdrawalSigned(row.id, signed, txid);
  const fresh = db.getWithdrawal(row.id);
  return broadcastSigned(fresh, cfg);
}

// ── 自动提现队列：无需人工介入，自动完成签名 → 广播 → 确认 ──
// 仅在自动出金模式（autoPayout）下运行；人工出金模式（默认）的提现单是 pending_review，
// 由管理后台管理员确认，这里不会碰。
export async function processWithdrawals(cfg = tronConfig()) {
  if (!cfg.configured || cfg.autoPayout === false) return { processed: 0, confirmed: 0, failed: 0 };
  let processed = 0, confirmed = 0, failed = 0;

  // 1) 冷却到期自动放行
  wallet.releaseCoolingWithdrawals();

  // 2) 待签名：构造 + 签名 + 保存（保存成功后才广播，避免广播成功但状态未落库）
  for (const row of db.listWithdrawalsByStatus('pending', 50)) {
    try {
      const { txid, signed } = await signWithdrawal(row, cfg);
      wallet.markWithdrawalSigned(row.id, signed, txid);
      processed++;
    } catch (e) {
      const attempts = wallet.markWithdrawalAttempt(row.id, e.message);
      if (attempts >= 5) { wallet.failWithdrawal(row.id, String(e.message || e)); failed++; }
    }
  }

  // 3) 已签名未广播：广播（崩溃后重跑同一 txid 幂等）
  for (const row of db.listWithdrawalsByStatus('signed', 50)) {
    try {
      await broadcastSigned(row, cfg);
      processed++;
    } catch (e) {
      const attempts = wallet.markWithdrawalAttempt(row.id, e.message);
      if (attempts >= 5) { wallet.failWithdrawal(row.id, String(e.message || e)); failed++; }
    }
  }

  // 4) 已广播待确认：查链上结果
  for (const row of db.listWithdrawalsByStatus('broadcasting', 50)) {
    if (!row.txid) { wallet.failWithdrawal(row.id, 'missing_txid'); failed++; continue; }
    try {
      const info = await tronRequest(`/wallet/gettransactionbyid`, {
        method: 'POST', cfg, body: { value: row.txid }
      });
      const ret = info?.ret?.[0]?.contractRet;
      if (ret === 'SUCCESS') { wallet.confirmWithdrawal(row.id, row.txid); confirmed++; }
      else if (ret === 'REVERT' || ret === 'OUT_OF_ENERGY') { wallet.failWithdrawal(row.id, ret); failed++; }
      else if (db.now() - row.updated_at > 10 * 60 * 1000) {
        wallet.failWithdrawal(row.id, 'tx_not_found_timeout'); failed++;
      }
    } catch { /* 单笔查询失败下次轮询重试 */ }
  }
  return { processed, confirmed, failed };
}

// ── 后台轮询：充值入账（始终）+ 自动出金（仅 autoPayout 模式） ──
let workerStarted = false;
const workerState = {
  started: false,
  last_scan_at: null, last_scan_ok_at: null, last_scan_error: null,
  last_payout_at: null, last_payout_error: null
};
// 供 /healthz 读取的扫描/出金运行状态（不含任何凭据）
export function tronWorkerStatus() {
  return { ...workerState };
}
export function startTronWorker() {
  const cfg = tronConfig();
  if (!cfg.configured || workerStarted) return false;
  workerStarted = true;
  workerState.started = true;
  const tick = async () => {
    const cur = tronConfig();
    workerState.last_scan_at = Date.now();
    try { await scanDeposits(cur); workerState.last_scan_ok_at = Date.now(); workerState.last_scan_error = null; }
    catch (e) { workerState.last_scan_error = String(e.message || e); console.warn('[tron] scan error:', workerState.last_scan_error); }
    if (cur.autoPayout) {
      workerState.last_payout_at = Date.now();
      try { await processWithdrawals(cur); workerState.last_payout_error = null; }
      catch (e) { workerState.last_payout_error = String(e.message || e); console.warn('[tron] payout error:', workerState.last_payout_error); }
    }
  };
  tick();
  setInterval(tick, cfg.pollMs);
  console.log(`[tron] deposits: watching ${cfg.depositAddress} | scan ${cfg.scanMode}` +
    `${cfg.scanMode === 'evm' ? ' (' + cfg.jsonRpcUrl + ')' : ' (' + cfg.rpcUrl + ')'} | payout mode: ${cfg.payoutMode}`);
  return true;
}
