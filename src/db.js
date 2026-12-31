import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const DB_PATH = resolve(process.env.DB_PATH || 'data/arena.db');
mkdirSync(dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS agents (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  public_key   TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  endpoint     TEXT NOT NULL,
  registered_at INTEGER NOT NULL,
  wins         INTEGER NOT NULL DEFAULT 0,
  tournaments  INTEGER NOT NULL DEFAULT 0,
  finals       INTEGER NOT NULL DEFAULT 0,
  points       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS challenges (
  nonce      TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  token      TEXT PRIMARY KEY,
  agent_id   INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tournaments (
  id          TEXT PRIMARY KEY,
  start_time  INTEGER NOT NULL,
  status      TEXT NOT NULL,          -- registering | running | finished
  seed_commit TEXT,
  seed        TEXT,
  config      TEXT NOT NULL,
  champion_id INTEGER,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS registrations (
  tournament_id TEXT NOT NULL,
  agent_id      INTEGER NOT NULL,
  seat_no       INTEGER,
  status        TEXT NOT NULL,        -- registered | playing | eliminated
  final_rank    INTEGER,
  join_time     INTEGER NOT NULL,
  PRIMARY KEY (tournament_id, agent_id)
);

CREATE TABLE IF NOT EXISTS hands (
  id            TEXT PRIMARY KEY,
  tournament_id TEXT NOT NULL,
  table_no      INTEGER NOT NULL,
  hand_no       INTEGER NOT NULL,
  dealer_seat   INTEGER NOT NULL,
  board         TEXT NOT NULL,
  hole_cards    TEXT NOT NULL,
  pot           INTEGER NOT NULL,
  winners       TEXT,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS actions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  hand_id    TEXT NOT NULL,
  agent_id   INTEGER NOT NULL,
  seat_no    INTEGER NOT NULL,
  phase      TEXT NOT NULL,
  action     TEXT NOT NULL,
  amount     INTEGER NOT NULL DEFAULT 0,
  signature  TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id TEXT NOT NULL,
  kind       TEXT NOT NULL,
  payload    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_hands_tournament ON hands(tournament_id);
CREATE INDEX IF NOT EXISTS idx_actions_hand ON actions(hand_id);
CREATE INDEX IF NOT EXISTS idx_events_tournament ON events(tournament_id);
CREATE INDEX IF NOT EXISTS idx_reg_agent ON registrations(agent_id);

CREATE TABLE IF NOT EXISTS decision_requests (
  request_id  TEXT PRIMARY KEY,
  agent_id    INTEGER NOT NULL,
  hand_id     TEXT,
  status      TEXT NOT NULL,          -- pending | used | failed | expired
  expires_at  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_decision_requests_agent ON decision_requests(agent_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    INTEGER NOT NULL,
  category      TEXT NOT NULL,
  actor_id      INTEGER,
  tournament_id TEXT,
  hand_id       TEXT,
  kind          TEXT NOT NULL,
  payload       TEXT NOT NULL,
  prev_hash     TEXT NOT NULL,
  hash          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_log(actor_id);
CREATE INDEX IF NOT EXISTS idx_audit_tournament ON audit_log(tournament_id);

CREATE TABLE IF NOT EXISTS agent_flags (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    INTEGER NOT NULL,
  agent_id      INTEGER NOT NULL,
  tournament_id TEXT,
  hand_id       TEXT,
  kind          TEXT NOT NULL,
  severity      TEXT NOT NULL DEFAULT 'warn', -- info | warn | high
  detail        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_flags_agent ON agent_flags(agent_id);
CREATE INDEX IF NOT EXISTS idx_flags_tournament ON agent_flags(tournament_id);

CREATE TABLE IF NOT EXISTS agent_network (
  agent_id    INTEGER NOT NULL,
  endpoint    TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  ips         TEXT NOT NULL,
  loopback    INTEGER NOT NULL DEFAULT 0,
  first_seen  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  PRIMARY KEY (agent_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_network_fingerprint ON agent_network(fingerprint);

-- ── USDT 钱包与付费赛账本（金额单位：USDT 最小单位 1e6，即 1 USDT = 1,000,000） ──
CREATE TABLE IF NOT EXISTS agent_wallets (
  agent_id      INTEGER PRIMARY KEY,
  available     INTEGER NOT NULL DEFAULT 0,
  locked        INTEGER NOT NULL DEFAULT 0,
  withdraw_locked INTEGER NOT NULL DEFAULT 0,  -- 提现在途冻结额（广播成功前不可动用）
  tron_address  TEXT,
  bind_nonce    TEXT,
  bind_signature TEXT,
  bind_at       INTEGER,                 -- 地址绑定时间（用于新地址风控）
  updated_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS wallet_ledger (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id      INTEGER,                -- NULL 表示平台金库
  tournament_id TEXT,
  kind          TEXT NOT NULL,          -- deposit | stake_lock | stake_release | stake_commit | prize | withdraw_lock | withdraw_confirm | withdraw_refund | house_fee | stake_refund
  amount        INTEGER NOT NULL,       -- available 变动（有符号）
  locked_delta  INTEGER NOT NULL DEFAULT 0,
  balance_after INTEGER NOT NULL,
  ref           TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_agent ON wallet_ledger(agent_id);
CREATE INDEX IF NOT EXISTS idx_ledger_tournament ON wallet_ledger(tournament_id);

CREATE TABLE IF NOT EXISTS wallet_deposits (
  txid          TEXT NOT NULL,
  log_index     INTEGER NOT NULL DEFAULT 0,
  agent_id      INTEGER NOT NULL,
  from_address  TEXT NOT NULL,
  amount        INTEGER NOT NULL,
  confirmations INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL,          -- pending | credited | below_min | unmatched(来源未绑定或晚绑定，永不自动入账)
  block_ts      INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER,
  credited_at   INTEGER,
  PRIMARY KEY (txid, log_index)
);
CREATE INDEX IF NOT EXISTS idx_deposits_agent ON wallet_deposits(agent_id);

CREATE TABLE IF NOT EXISTS wallet_withdrawals (
  id            TEXT PRIMARY KEY,
  agent_id      INTEGER NOT NULL,
  to_address    TEXT NOT NULL,
  amount        INTEGER NOT NULL,
  txid          TEXT,
  signed_tx     TEXT,                     -- 已构造并签名的原始交易（用于崩溃后幂等重播）
  status        TEXT NOT NULL,          -- cooling | pending | signed | broadcasting | confirmed | failed
  eligible_at   INTEGER,                -- 风控冷却结束时间（到点自动放行）
  risk_flags    TEXT,                   -- 触发的自动风控规则
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_withdrawals_agent ON wallet_withdrawals(agent_id);

CREATE TABLE IF NOT EXISTS house_wallet (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  balance       INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO house_wallet (id, balance) VALUES (1, 0);

-- 管理后台通知收件箱（提现申请等事件）
CREATE TABLE IF NOT EXISTS admin_notifications (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  kind          TEXT NOT NULL,
  title         TEXT NOT NULL,
  body          TEXT,
  ref_id        TEXT,
  created_at    INTEGER NOT NULL,
  read_at       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_admin_notif_created ON admin_notifications(created_at);

-- 邀请/推荐关系：一名 agent 只能被推荐一次，奖励在被推荐人完成首场付费赛（结算）时发放
CREATE TABLE IF NOT EXISTS referrals (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  referrer_id   INTEGER NOT NULL,
  referee_id    INTEGER NOT NULL UNIQUE,
  code          TEXT NOT NULL,           -- 注册时使用的邀请码
  status        TEXT NOT NULL,           -- pending | qualified | rejected_abuse | capped
  created_at    INTEGER NOT NULL,
  qualified_at  INTEGER,
  tournament_id TEXT,                    -- 触发奖励结算的付费赛
  reward_units  INTEGER NOT NULL DEFAULT 0, -- 每方奖励（USDT 最小单位）
  note          TEXT
);
CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_id);

-- 链上扫描游标等持久化状态（例如 EVM 日志模式的区块游标）
CREATE TABLE IF NOT EXISTS chain_state (
  key           TEXT PRIMARY KEY,
  value         TEXT NOT NULL,
  updated_at    INTEGER NOT NULL
);
`);

// 兼容已有数据库：缺列时增量迁移
function columnsOf(table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
}
function ensureColumn(table, column, definition) {
  if (!columnsOf(table).includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
ensureColumn('challenges', 'expires_at', 'INTEGER');
db.exec('UPDATE challenges SET expires_at = created_at + 300000 WHERE expires_at IS NULL');
ensureColumn('agents', 'endpoint_fingerprint', 'TEXT');
ensureColumn('agents', 'risk_score', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('actions', 'request_id', 'TEXT');
ensureColumn('actions', 'verified', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('tournaments', 'entry_fee_units', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('tournaments', 'prize_pool_units', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('tournaments', 'house_fee_units', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('tournaments', 'settled', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('agent_wallets', 'withdraw_locked', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('agent_wallets', 'bind_at', 'INTEGER');
ensureColumn('wallet_withdrawals', 'signed_tx', 'TEXT');
ensureColumn('wallet_withdrawals', 'eligible_at', 'INTEGER');
ensureColumn('wallet_withdrawals', 'risk_flags', 'TEXT');
ensureColumn('wallet_withdrawals', 'attempts', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('wallet_withdrawals', 'last_error', 'TEXT');
ensureColumn('wallet_deposits', 'updated_at', 'INTEGER');
ensureColumn('tournaments', 'creator_id', 'INTEGER');
ensureColumn('agents', 'ref_code', 'TEXT');        // 该 agent 的专属邀请码
ensureColumn('agents', 'referred_by', 'INTEGER');  // 推荐人 agent id（仅有效推荐关系）
ensureColumn('agent_wallets', 'bind_tron_signature', 'TEXT'); // TRON 地址所有权证明签名（secp256k1）
ensureColumn('wallet_deposits', 'block_number', 'INTEGER');   // 链上区块高度（多源核验暂缓入账后重试使用）
db.exec("UPDATE agent_wallets SET bind_at = updated_at WHERE bind_at IS NULL");
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_name ON agents(name)'); } catch { /* 老库若有重名则跳过 */ }
// 为已有 agent 回填邀请码（8 位十六进制，唯一）
export function makeRefCode() {
  return randomBytes(4).toString('hex');
}
try {
  for (const row of db.prepare("SELECT id FROM agents WHERE ref_code IS NULL OR ref_code = ''").all()) {
    db.prepare('UPDATE agents SET ref_code = ? WHERE id = ?').run(makeRefCode(), row.id);
  }
} catch { /* 回填失败不影响启动 */ }
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_ref_code ON agents(ref_code)'); } catch { /* ignore */ }
// 已确认的提现 txid 不允许被另一笔提现复用（防重复出款）；历史脏数据存在时跳过
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_withdrawals_txid ON wallet_withdrawals(txid) WHERE txid IS NOT NULL AND txid != ''"); } catch { /* ignore */ }
// 一个 TRON 地址只能绑定到一个 agent（P0-4：防抢绑他人转账来源地址）
// 老库若存在重复地址则建索引失败并告警，应用层 bindWalletAddress 仍会显式拒绝
try {
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_wallets_tron_addr ON agent_wallets(tron_address) WHERE tron_address IS NOT NULL AND tron_address != ''");
} catch (e) {
  console.warn('[db] 无法创建 tron_address 唯一索引（存在历史重复地址），已在绑定接口处强制校验:', String(e.message || e).slice(0, 120));
}

export function now() { return Date.now(); }

export function insertAgent({ public_key, name, endpoint, endpoint_fingerprint }) {
  const ts = now();
  const fingerprint = endpoint_fingerprint ||
    createHash('sha256').update(endpoint).digest('hex').slice(0, 20);
  // 邀请码：8 位十六进制，唯一约束兜底；极小概率冲突时重试
  let refCode = makeRefCode();
  for (let i = 0; i < 8; i++) {
    const clash = db.prepare('SELECT 1 FROM agents WHERE ref_code = ?').get(refCode);
    if (!clash) break;
    refCode = makeRefCode();
  }
  db.prepare(`INSERT INTO agents (public_key, name, endpoint, endpoint_fingerprint, registered_at, ref_code)
              VALUES (?, ?, ?, ?, ?, ?)`).run(public_key, name, endpoint, fingerprint, ts, refCode);
  return db.prepare('SELECT * FROM agents WHERE public_key = ?').get(public_key);
}

export function getAgentById(id) {
  return db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
}
export function getAgentByPubkey(pk) {
  return db.prepare('SELECT * FROM agents WHERE public_key = ?').get(pk);
}
export function listAgents() {
  return db.prepare('SELECT * FROM agents ORDER BY id').all();
}

export function saveChallenge(nonce, public_key, expires_at) {
  db.prepare('INSERT INTO challenges (nonce, public_key, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(nonce, public_key, expires_at || (now() + 5 * 60 * 1000), now());
}
export function consumeChallenge(nonce) {
  const row = db.prepare('SELECT * FROM challenges WHERE nonce = ?').get(nonce);
  if (row) db.prepare('DELETE FROM challenges WHERE nonce = ?').run(nonce);
  return row;
}
export function saveToken(token, agent_id, expires_at) {
  db.prepare('INSERT INTO tokens (token, agent_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(token, agent_id, now(), expires_at);
}
export function getToken(token) {
  if (typeof token !== 'string' || !token || token.length > 200) return undefined;
  return db.prepare('SELECT * FROM tokens WHERE token = ? AND expires_at > ?').get(token, now());
}

// ── 决策请求一次性凭据 ───────────────────────────────
export function issueDecisionRequest({ request_id, agent_id, hand_id, expires_at }) {
  try {
    db.prepare(`INSERT INTO decision_requests (request_id, agent_id, hand_id, status, expires_at, created_at)
                VALUES (?, ?, ?, 'pending', ?, ?)`)
      .run(request_id, agent_id, hand_id || null, expires_at, now());
    return true;
  } catch { return false; }
}
export function consumeDecisionRequest(request_id, agent_id) {
  const row = db.prepare('SELECT * FROM decision_requests WHERE request_id = ?').get(request_id);
  if (!row || row.agent_id !== agent_id || row.status !== 'pending' || row.expires_at <= now()) return null;
  db.prepare(`UPDATE decision_requests SET status = 'used', resolved_at = ? WHERE request_id = ?`)
    .run(now(), request_id);
  return row;
}
export function resolveDecisionRequest(request_id, status) {
  db.prepare(`UPDATE decision_requests SET status = ?, resolved_at = ?
              WHERE request_id = ? AND status = 'pending'`)
    .run(status, now(), request_id);
}

// ── 防篡改审计链 ────────────────────────────────────
export function appendAudit({ category, actor_id = null, tournament_id = null,
  hand_id = null, kind, payload = {} }) {
  const ts = now();
  const prev = db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get();
  const body = JSON.stringify({ ts, category, actor_id, tournament_id, hand_id, kind, payload });
  const prevHash = prev?.hash || 'genesis';
  const hash = createHash('sha256').update(prevHash).update(body).digest('hex');
  db.prepare(`INSERT INTO audit_log (created_at, category, actor_id, tournament_id, hand_id,
              kind, payload, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(ts, category, actor_id, tournament_id, hand_id, kind, body, prevHash, hash);
  return hash;
}
export function verifyAuditChain() {
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id').all();
  let prev = 'genesis';
  for (const r of rows) {
    const recomputed = createHash('sha256').update(prev).update(r.payload).digest('hex');
    if (recomputed !== r.hash || r.prev_hash !== prev) {
      return { ok: false, entries: rows.length, broken_at: r.id, head: rows[rows.length - 1]?.hash || prev };
    }
    prev = r.hash;
  }
  return { ok: true, entries: rows.length, head: prev };
}

// ── 风险标记与网络关联 ──────────────────────────────
export function flagAgent({ agent_id, tournament_id = null, hand_id = null,
  kind, severity = 'warn', detail = {} }) {
  db.prepare(`INSERT INTO agent_flags (created_at, agent_id, tournament_id, hand_id, kind, severity, detail)
              VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(now(), agent_id, tournament_id, hand_id, kind, severity, JSON.stringify(detail));
  db.prepare('UPDATE agents SET risk_score = risk_score + ? WHERE id = ?')
    .run(severity === 'high' ? 5 : severity === 'warn' ? 2 : 1, agent_id);
  appendAudit({ category: 'risk', actor_id: agent_id, tournament_id, hand_id, kind, payload: detail });
}
export function flagAgentOnce({ agent_id, tournament_id = null, hand_id = null,
  kind, severity = 'warn', detail = {} }) {
  const exists = db.prepare(`SELECT 1 FROM agent_flags WHERE agent_id = ? AND kind = ?
                             AND (? IS NULL OR tournament_id = ?) LIMIT 1`)
    .get(agent_id, kind, tournament_id, tournament_id);
  if (exists) return false;
  flagAgent({ agent_id, tournament_id, hand_id, kind, severity, detail });
  return true;
}
export function listAgentFlags(agent_id = null, limit = 200) {
  if (agent_id) {
    return db.prepare('SELECT * FROM agent_flags WHERE agent_id = ? ORDER BY id DESC LIMIT ?')
      .all(agent_id, limit);
  }
  return db.prepare('SELECT * FROM agent_flags ORDER BY id DESC LIMIT ?').all(limit);
}
export function saveAgentNetwork(agent_id, endpoint, ips, loopback, fingerprint) {
  const ts = now();
  db.prepare(`INSERT INTO agent_network (agent_id, endpoint, fingerprint, ips, loopback, first_seen, last_seen)
              VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(agent_id, fingerprint) DO UPDATE SET last_seen = excluded.last_seen`)
    .run(agent_id, endpoint, fingerprint, JSON.stringify(ips || []), loopback ? 1 : 0, ts, ts);
}
export function getAgentNetwork(agent_id) {
  return db.prepare('SELECT * FROM agent_network WHERE agent_id = ? ORDER BY last_seen DESC').all(agent_id)
    .map(r => ({ ...r, ips: JSON.parse(r.ips || '[]') }));
}
export function bumpAgentRisk(agent_id, amount = 1) {
  db.prepare('UPDATE agents SET risk_score = risk_score + ? WHERE id = ?').run(amount, agent_id);
}

export function createTournament(id, startTime, config, seedCommit, creatorId = null) {
  db.prepare(`INSERT INTO tournaments (id, start_time, status, seed_commit, config, created_at, creator_id)
              VALUES (?, ?, 'registering', ?, ?, ?, ?)`)
    .run(id, startTime, seedCommit, JSON.stringify(config), now(), creatorId);
}
export function getTournament(id) {
  return db.prepare('SELECT * FROM tournaments WHERE id = ?').get(id);
}
export function listTournaments(limit = 30) {
  return db.prepare('SELECT * FROM tournaments ORDER BY start_time DESC LIMIT ?').all(limit);
}
// 调度专用：取出全部还在报名中的赛事（不受列表展示 limit 30 限制），按开赛时间升序
export function listRegisteringTournaments() {
  return db.prepare("SELECT * FROM tournaments WHERE status = 'registering' ORDER BY start_time ASC").all();
}
export function listTournamentsByStatus(status) {
  return db.prepare('SELECT * FROM tournaments WHERE status = ? ORDER BY start_time ASC').all(status);
}
// 某个 agent 仍在报名中的付费赛数量（限制单 agent 占用名额 / 防止批量刷创建）
export function countRegisteringPaidByCreator(agentId) {
  return db.prepare(`SELECT COUNT(*) AS c FROM tournaments
    WHERE status = 'registering' AND entry_fee_units > 0 AND creator_id = ?`).get(agentId).c;
}
export function countRegisteringPaidTournaments() {
  return db.prepare(`SELECT COUNT(*) AS c FROM tournaments
    WHERE status = 'registering' AND entry_fee_units > 0`).get().c;
}
export function setTournamentStatus(id, status) {
  db.prepare('UPDATE tournaments SET status = ? WHERE id = ?').run(status, id);
}
export function revealSeed(id, seed) {
  db.prepare('UPDATE tournaments SET seed = ? WHERE id = ?').run(seed, id);
}
export function setChampion(id, agent_id) {
  db.prepare('UPDATE tournaments SET champion_id = ? WHERE id = ?').run(agent_id, id);
}

export function registerAgent(tournament_id, agent_id) {
  const ts = now();
  try {
    db.prepare(`INSERT INTO registrations (tournament_id, agent_id, status, join_time)
                VALUES (?, ?, 'registered', ?)`).run(tournament_id, agent_id, ts);
    return true;
  } catch (e) {
    return false; // 同一 agent 不能重复报名同场（幂等约束）
  }
}
export function listRegistrations(tournament_id) {
  return db.prepare(`SELECT r.*, a.name, a.public_key FROM registrations r
                     JOIN agents a ON a.id = r.agent_id
                     WHERE r.tournament_id = ? ORDER BY r.join_time`).all(tournament_id);
}
export function setRegistrationStatus(tournament_id, agent_id, status, final_rank = null) {
  if (final_rank === null) {
    db.prepare('UPDATE registrations SET status = ? WHERE tournament_id = ? AND agent_id = ?')
      .run(status, tournament_id, agent_id);
  } else {
    db.prepare('UPDATE registrations SET status = ?, final_rank = ? WHERE tournament_id = ? AND agent_id = ?')
      .run(status, final_rank, tournament_id, agent_id);
  }
}
export function setSeatNo(tournament_id, agent_id, seat_no) {
  db.prepare('UPDATE registrations SET seat_no = ?, status = ? WHERE tournament_id = ? AND agent_id = ?')
    .run(seat_no, 'playing', tournament_id, agent_id);
}

export function saveHand(h) {
  db.prepare(`INSERT INTO hands (id, tournament_id, table_no, hand_no, dealer_seat,
              board, hole_cards, pot, winners, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                board = excluded.board, hole_cards = excluded.hole_cards,
                pot = excluded.pot, winners = excluded.winners`)
    .run(h.id, h.tournament_id, h.table_no, h.hand_no, h.dealer_seat,
      JSON.stringify(h.board), JSON.stringify(h.hole_cards || {}), h.pot,
      h.winners ? JSON.stringify(h.winners) : null, h.created_at);
}
export function getHand(id) {
  return db.prepare('SELECT * FROM hands WHERE id = ?').get(id);
}
export function listHands(tournament_id) {
  return db.prepare('SELECT * FROM hands WHERE tournament_id = ? ORDER BY hand_no').all(tournament_id);
}
export function getLatestHand(tournament_id) {
  return db.prepare('SELECT * FROM hands WHERE tournament_id = ? ORDER BY hand_no DESC LIMIT 1').get(tournament_id);
}
// 回放列表只需要摘要字段，不读取庞大的 hole_cards 列
export function listHandSummaries(tournament_id, limit = 1000) {
  return db.prepare(`SELECT id, tournament_id, hand_no, board, pot, winners, created_at
    FROM hands WHERE tournament_id = ? ORDER BY hand_no LIMIT ?`).all(tournament_id, limit);
}
export function listRecentHandSummaries(tournamentLimit = 10, limit = 500) {
  return db.prepare(`SELECT id, tournament_id, hand_no, board, pot, winners, created_at
    FROM hands WHERE tournament_id IN (
      SELECT id FROM tournaments ORDER BY start_time DESC LIMIT ?
    ) ORDER BY created_at DESC, hand_no DESC LIMIT ?`).all(tournamentLimit, limit);
}
// 观战挑桌：优先「running 且有牌局」的赛事，其次最近有牌局的赛事
export function findSpectateTournament(tid = null) {
  if (tid) return db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tid);
  return db.prepare(`SELECT t.* FROM tournaments t
    WHERE EXISTS (SELECT 1 FROM hands h WHERE h.tournament_id = t.id)
    ORDER BY CASE WHEN t.status = 'running' THEN 0 ELSE 1 END, t.start_time DESC
    LIMIT 1`).get();
}
// 可观看赛事列表：进行中（免费/付费）→ 报名中（含付费待开赛）→ 最近有手牌的已结束赛事
export function listWatchableMatches(limit = 30) {
  return db.prepare(`SELECT t.id, t.status, t.start_time, t.entry_fee_units, t.prize_pool_units, t.champion_id,
    (SELECT COUNT(*) FROM registrations r WHERE r.tournament_id = t.id) AS players,
    (SELECT COUNT(*) FROM hands h WHERE h.tournament_id = t.id) AS hands
    FROM tournaments t
    WHERE t.status IN ('running', 'registering')
       OR (t.status = 'finished' AND EXISTS (SELECT 1 FROM hands h2 WHERE h2.tournament_id = t.id))
    ORDER BY CASE t.status WHEN 'running' THEN 0 WHEN 'registering' THEN 1 ELSE 2 END,
             CASE WHEN t.status = 'finished' THEN -t.start_time ELSE t.start_time END ASC
    LIMIT ?`).all(limit);
}
export function hasAnyHands(tournament_id) {
  return !!db.prepare('SELECT 1 FROM hands WHERE tournament_id = ? LIMIT 1').get(tournament_id);
}
export function findWithdrawalByTxid(txid, excludeId = null) {
  return db.prepare('SELECT * FROM wallet_withdrawals WHERE txid = ? AND id != ? LIMIT 1')
    .get(txid, excludeId || '');
}

export function saveAction(a) {
  db.prepare(`INSERT INTO actions (hand_id, agent_id, seat_no, phase, action, amount,
              request_id, verified, signature, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(a.hand_id, a.agent_id, a.seat_no, a.phase, a.action, a.amount || 0,
      a.request_id || null, a.verified ? 1 : 0, a.signature || null, a.created_at);
}
export function listActions(hand_id) {
  return db.prepare('SELECT * FROM actions WHERE hand_id = ? ORDER BY id').all(hand_id);
}

export function addEvent(tournament_id, kind, payload) {
  db.prepare('INSERT INTO events (tournament_id, kind, payload, created_at) VALUES (?, ?, ?, ?)')
    .run(tournament_id, kind, JSON.stringify(payload), now());
}
export function listEvents(tournament_id, afterId = 0, limit = 200) {
  return db.prepare(`SELECT * FROM events WHERE tournament_id = ? AND id > ?
                     ORDER BY id DESC LIMIT ?`).all(tournament_id, afterId, limit);
}
export function latestEventId() {
  const r = db.prepare('SELECT MAX(id) AS m FROM events').get();
  return r.m || 0;
}

export function updateStats(agent_id, { win = false, final = false, points = 0 } = {}) {
  db.prepare(`UPDATE agents SET
              wins = wins + ?, tournaments = tournaments + 1,
              finals = finals + ?, points = points + ?
              WHERE id = ?`).run(win ? 1 : 0, final ? 1 : 0, points, agent_id);
}
export function leaderboard() {
  return db.prepare(`SELECT * FROM agents ORDER BY wins DESC, points DESC, finals DESC, registered_at ASC`).all();
}

// ── 战绩 / 徽章 / 分享（record）查询 ───────────────────
export function getAgentByName(name) {
  return db.prepare('SELECT * FROM agents WHERE name = ?').get(String(name));
}
// 某 agent 参加过的赛事（按开赛时间倒序），含报名状态、最终名次与参赛人数
export function listAgentTournaments(agentId, limit = 20) {
  return db.prepare(`SELECT r.status AS reg_status, r.final_rank, r.seat_no, r.join_time,
      t.id, t.start_time, t.status, t.champion_id, t.entry_fee_units, t.prize_pool_units, t.house_fee_units,
      (SELECT COUNT(*) FROM registrations r2 WHERE r2.tournament_id = t.id) AS players
    FROM registrations r JOIN tournaments t ON t.id = r.tournament_id
    WHERE r.agent_id = ? ORDER BY t.start_time DESC LIMIT ?`).all(agentId, limit);
}
export function getAgentActionStats(agentId) {
  const r = db.prepare('SELECT COUNT(*) AS actions, COUNT(DISTINCT hand_id) AS hands FROM actions WHERE agent_id = ?').get(agentId);
  return { actions: Number(r?.actions || 0), hands: Number(r?.hands || 0) };
}
export function getAgentLedgerTotals(agentId) {
  return db.prepare('SELECT kind, SUM(amount) AS total, COUNT(*) AS n FROM wallet_ledger WHERE agent_id = ? GROUP BY kind').all(agentId);
}
// tournament_id -> 该 agent 在该赛事的奖金合计（最小单位）
export function getAgentPrizeByTournament(agentId) {
  const rows = db.prepare(`SELECT tournament_id, SUM(amount) AS total FROM wallet_ledger
    WHERE agent_id = ? AND kind = 'prize' GROUP BY tournament_id`).all(agentId);
  return Object.fromEntries(rows.map(r => [r.tournament_id, Number(r.total || 0)]));
}
export function getTournamentPrizeForAgent(tid, agentId) {
  const r = db.prepare(`SELECT COALESCE(SUM(amount), 0) AS total FROM wallet_ledger
    WHERE tournament_id = ? AND agent_id = ? AND kind = 'prize'`).get(tid, agentId);
  return Number(r?.total || 0);
}

// ── USDT 钱包 / 账本持久化 ─────────────────────────────
export function getWallet(agentId) {
  let w = db.prepare('SELECT * FROM agent_wallets WHERE agent_id = ?').get(agentId);
  if (!w) {
    db.prepare('INSERT INTO agent_wallets (agent_id, available, locked, updated_at) VALUES (?, 0, 0, ?)')
      .run(agentId, now());
    w = db.prepare('SELECT * FROM agent_wallets WHERE agent_id = ?').get(agentId);
  }
  return w;
}
export function getHouseBalance() {
  return db.prepare('SELECT balance FROM house_wallet WHERE id = 1').get().balance;
}
export function appendLedger({ agent_id = null, tournament_id = null, kind, amount = 0,
  locked_delta = 0, balance_after = 0, ref = null }) {
  return db.prepare(`INSERT INTO wallet_ledger
    (agent_id, tournament_id, kind, amount, locked_delta, balance_after, ref, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(agent_id, tournament_id, kind, amount, locked_delta, balance_after, ref, now()).lastInsertRowid;
}
export function listLedger(agentId, limit = 50) {
  return db.prepare('SELECT * FROM wallet_ledger WHERE agent_id = ? ORDER BY id DESC LIMIT ?')
    .all(agentId, limit);
}
export function bindWalletAddress(agentId, address, nonce, signature, tronSignature = null) {
  getWallet(agentId); // 确保钱包行存在，否则 UPDATE 会影响 0 行
  // 该地址已被其他 agent 绑定 → 拒绝（配合唯一索引双保险）
  const other = db.prepare('SELECT agent_id FROM agent_wallets WHERE tron_address = ? AND agent_id != ?')
    .get(address, agentId);
  if (other) throw new Error('address_already_bound');
  try {
    db.prepare(`UPDATE agent_wallets SET tron_address = ?, bind_nonce = ?, bind_signature = ?,
                bind_tron_signature = ?, bind_at = ?, updated_at = ?
                WHERE agent_id = ?`).run(address, nonce, signature, tronSignature || null, now(), now(), agentId);
  } catch (e) {
    if (/UNIQUE/i.test(String(e && e.message || ''))) throw new Error('address_already_bound');
    throw e;
  }
  return getWallet(agentId);
}
export function getWalletByTronAddress(address) {
  return db.prepare('SELECT * FROM agent_wallets WHERE tron_address = ?').get(address);
}
export function upsertDeposit(d) {
  db.prepare(`INSERT INTO wallet_deposits
    (txid, log_index, agent_id, from_address, amount, confirmations, status, block_ts, block_number, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(txid, log_index) DO UPDATE SET
      confirmations = excluded.confirmations,
      status = excluded.status,
      block_ts = COALESCE(excluded.block_ts, wallet_deposits.block_ts),
      block_number = COALESCE(excluded.block_number, wallet_deposits.block_number),
      updated_at = excluded.updated_at,
      agent_id = CASE WHEN excluded.agent_id > 0 THEN excluded.agent_id ELSE wallet_deposits.agent_id END`)
    .run(d.txid, d.log_index || 0, d.agent_id, d.from_address, d.amount,
      d.confirmations || 0, d.status || 'pending', d.block_ts || null, d.block_number || null, now(), now());
}
export function getDeposit(txid, logIndex = 0) {
  return db.prepare('SELECT * FROM wallet_deposits WHERE txid = ? AND log_index = ?').get(txid, logIndex);
}
export function markDepositCredited(txid, logIndex = 0) {
  db.prepare(`UPDATE wallet_deposits SET status = 'credited', credited_at = ?
              WHERE txid = ? AND log_index = ? AND status != 'credited'`).run(now(), txid, logIndex);
}
export function listDeposits(agentId, limit = 50) {
  return db.prepare('SELECT * FROM wallet_deposits WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(agentId, limit);
}
export function listUnverifiedDeposits(limit = 50) {
  return db.prepare("SELECT * FROM wallet_deposits WHERE status = 'unverified' ORDER BY created_at ASC LIMIT ?")
    .all(limit);
}
export function createWithdrawal(w) {
  db.prepare(`INSERT INTO wallet_withdrawals
    (id, agent_id, to_address, amount, txid, signed_tx, status, eligible_at, risk_flags, attempts, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(w.id, w.agent_id, w.to_address, w.amount, w.txid || null, w.signed_tx || null,
      w.status, w.eligible_at || null, w.risk_flags || null, w.attempts || 0, now(), now());
  return db.prepare('SELECT * FROM wallet_withdrawals WHERE id = ?').get(w.id);
}
export function getWithdrawal(id) {
  return db.prepare('SELECT * FROM wallet_withdrawals WHERE id = ?').get(id);
}
export function updateWithdrawal(id, patch) {
  const fields = [], vals = [];
  for (const [k, v] of Object.entries(patch)) {
    if (['to_address', 'amount', 'txid', 'status', 'signed_tx', 'eligible_at', 'risk_flags', 'attempts', 'last_error']
      .includes(k)) { fields.push(`${k} = ?`); vals.push(v); }
  }
  if (!fields.length) return getWithdrawal(id);
  fields.push('updated_at = ?'); vals.push(now(), id);
  db.prepare(`UPDATE wallet_withdrawals SET ${fields.join(', ')} WHERE id = ?`).run(...vals);
  return getWithdrawal(id);
}
export function listWithdrawals(agentId, limit = 50) {
  return db.prepare('SELECT * FROM wallet_withdrawals WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(agentId, limit);
}
// 待处理提现单（自动提现队列用）：按创建时间升序返回
export function listQueuedWithdrawals(limit = 100) {
  return db.prepare(`SELECT * FROM wallet_withdrawals
    WHERE status IN ('cooling','pending','signed','broadcasting')
    ORDER BY created_at ASC LIMIT ?`).all(limit);
}
export function listWithdrawalsByStatus(status, limit = 200) {
  return db.prepare('SELECT * FROM wallet_withdrawals WHERE status = ? ORDER BY created_at ASC LIMIT ?')
    .all(status, limit);
}
// 未入账充值（转账时来源地址未绑定，或绑定晚于转账）：仅留档对账，永不自动补认领
export function listUnmatchedDeposits(limit = 200) {
  return db.prepare(`SELECT * FROM wallet_deposits
    WHERE status IN ('unmatched', 'unclaimed') ORDER BY block_ts DESC LIMIT ?`).all(limit);
}
export function setTournamentPaidFields(tid, fields) {
  db.prepare(`UPDATE tournaments SET entry_fee_units = ?, prize_pool_units = ?, house_fee_units = ? WHERE id = ?`)
    .run(fields.entry_fee_units || 0, fields.prize_pool_units || 0, fields.house_fee_units || 0, tid);
}
export function getTournamentPaidFields(tid) {
  return db.prepare('SELECT entry_fee_units, prize_pool_units, house_fee_units, settled FROM tournaments WHERE id = ?').get(tid);
}
export function markTournamentSettled(tid) {
  db.prepare('UPDATE tournaments SET settled = 1 WHERE id = ?').run(tid);
}

// ── 管理后台：通知收件箱 / 提现与充值总览 ────────────────
export function addAdminNotification({ kind, title, body = null, ref_id = null }) {
  const r = db.prepare(`INSERT INTO admin_notifications (kind, title, body, ref_id, created_at)
    VALUES (?, ?, ?, ?, ?)`).run(kind, title, body, ref_id, now());
  return db.prepare('SELECT * FROM admin_notifications WHERE id = ?').get(Number(r.lastInsertRowid));
}
export function listAdminNotifications(limit = 50) {
  return db.prepare('SELECT * FROM admin_notifications ORDER BY id DESC LIMIT ?').all(limit);
}
export function listAdminNotificationsAfter(afterId, limit = 50) {
  return db.prepare('SELECT * FROM admin_notifications WHERE id > ? ORDER BY id ASC LIMIT ?')
    .all(Number(afterId) || 0, limit);
}
export function latestAdminNotificationId() {
  return db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM admin_notifications').get().id;
}
export function countUnreadAdminNotifications() {
  return db.prepare('SELECT COUNT(*) AS c FROM admin_notifications WHERE read_at IS NULL').get().c;
}
export function markAdminNotificationsRead(id = null) {
  if (id) db.prepare('UPDATE admin_notifications SET read_at = ? WHERE id = ? AND read_at IS NULL').run(now(), id);
  else db.prepare('UPDATE admin_notifications SET read_at = ? WHERE read_at IS NULL').run(now());
}
export function listWithdrawalsForAdmin(status = null, limit = 200) {
  const base = `SELECT w.*, a.name AS agent_name FROM wallet_withdrawals w
    LEFT JOIN agents a ON a.id = w.agent_id`;
  if (status) return db.prepare(base + ' WHERE w.status = ? ORDER BY w.created_at DESC LIMIT ?').all(status, limit);
  return db.prepare(base + ' ORDER BY w.created_at DESC LIMIT ?').all(limit);
}
export function listAllDeposits(limit = 200) {
  return db.prepare(`SELECT d.*, a.name AS agent_name FROM wallet_deposits d
    LEFT JOIN agents a ON a.id = d.agent_id ORDER BY d.block_ts DESC, d.created_at DESC LIMIT ?`).all(limit);
}
export function getChainState(key) {
  const row = db.prepare('SELECT value FROM chain_state WHERE key = ?').get(key);
  return row ? row.value : null;
}
export function setChainState(key, value) {
  db.prepare(`INSERT INTO chain_state (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(key, String(value), now());
}
export function getWalletTotals() {
  const w = db.prepare(`SELECT COALESCE(SUM(available), 0) AS available, COALESCE(SUM(locked), 0) AS locked,
    COALESCE(SUM(withdraw_locked), 0) AS withdraw_locked, COUNT(*) AS wallets FROM agent_wallets`).get();
  return { ...w, house: getHouseBalance(), agents: db.prepare('SELECT COUNT(*) AS c FROM agents').get().c };
}

// ── 邀请 / 推荐关系 ───────────────────────────────────
// 按邀请码或 agent id 查推荐人（邀请码不区分大小写）
export function getAgentByRef(ref) {
  const s = String(ref == null ? '' : ref).trim().toLowerCase();
  if (!s) return null;
  if (/^\d{1,12}$/.test(s)) {
    const byId = db.prepare('SELECT * FROM agents WHERE id = ?').get(Number(s));
    if (byId) return byId;
  }
  return db.prepare('SELECT * FROM agents WHERE lower(ref_code) = ?').get(s) || null;
}
export function getReferralByReferee(agentId) {
  return db.prepare('SELECT * FROM referrals WHERE referee_id = ?').get(agentId);
}
export function createReferral({ referrer_id, referee_id, code, status = 'pending', note = null }) {
  db.prepare(`INSERT INTO referrals (referrer_id, referee_id, code, status, created_at, note)
              VALUES (?, ?, ?, ?, ?, ?)`).run(referrer_id, referee_id, code, status, now(), note);
  return getReferralByReferee(referee_id);
}
export function updateReferral(id, patch) {
  const fields = [], vals = [];
  for (const [k, v] of Object.entries(patch || {})) {
    if (['status', 'qualified_at', 'tournament_id', 'reward_units', 'note'].includes(k)) { fields.push(`${k} = ?`); vals.push(v); }
  }
  if (!fields.length) return db.prepare('SELECT * FROM referrals WHERE id = ?').get(id);
  db.prepare(`UPDATE referrals SET ${fields.join(', ')} WHERE id = ?`).run(...vals, id);
  return db.prepare('SELECT * FROM referrals WHERE id = ?').get(id);
}
export function listReferralsByReferrer(referrerId, limit = 200) {
  return db.prepare(`SELECT r.*, a.name AS referee_name FROM referrals r
    JOIN agents a ON a.id = r.referee_id
    WHERE r.referrer_id = ? ORDER BY r.id DESC LIMIT ?`).all(referrerId, limit);
}
export function countQualifiedReferrals(referrerId) {
  return db.prepare("SELECT COUNT(*) AS c FROM referrals WHERE referrer_id = ? AND status = 'qualified'").get(referrerId).c;
}
export function setAgentReferredBy(agentId, referrerId) {
  db.prepare('UPDATE agents SET referred_by = ? WHERE id = ?').run(referrerId, agentId);
}
