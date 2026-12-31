// 观战多赛事切换验证：免费赛与付费赛（进行中/报名中/已结束）都可在观看列表中看到并切换
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'arena-spectate-'));
process.env.DB_PATH = join(dir, 'spectate.db');
const db = await import('../src/db.js');

const PORT = 36691;
const base = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let proc = null;
after(() => {
  try { proc?.kill('SIGKILL'); } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

async function get(path) {
  const r = await fetch(base + path);
  const j = await r.json().catch(() => ({}));
  return { status: r.status, body: j };
}

const mkConfig = (feeUnits = 0) => JSON.stringify({
  start_chips: 2500, sb: 50, bb: 100, blind_levels: 6, level_minutes: 10,
  table_size: 6, min_players: 2, max_players: 96, entry_fee_units: feeUnits
});

function seedHand(tid, handNo = 1, pot = 300) {
  db.saveHand({
    id: `${tid}-H${String(handNo).padStart(4, '0')}`, tournament_id: tid, table_no: 1, hand_no: handNo,
    dealer_seat: 1, board: ['As', 'Kd', '7c', '2h', '9s'], hole_cards: {},
    pot, winners: [{ seat: 1, amount: pot }], created_at: Date.now()
  });
}

test('观战：付费赛与免费赛均出现在观看列表，可按 tournament 切换', { timeout: 60_000 }, async () => {
  // 先启动服务再写测试数据，避免被启动时的“中断赛事收尾”逻辑改成 finished
  proc = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env, PORT: String(PORT), DB_PATH: join(dir, 'spectate.db'),
      ARENA_SECRET: 'spectate-test-secret', ADMIN_TOKEN: 'spectate-admin-token',
      TOURNAMENT_TICK_MS: '600000', REGISTER_RATE_LIMIT: '30'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/tournaments'); if (r.ok) break; } catch { /* retry */ }
    await sleep(100);
  }

  const a = db.insertAgent({ public_key: 'pk-spec-1', name: 'SpecBot-A', endpoint: 'https://example.com/a' });
  const b = db.insertAgent({ public_key: 'pk-spec-2', name: 'SpecBot-B', endpoint: 'https://example.com/b' });
  const now = Date.now();

  // 1) 免费赛进行中
  db.createTournament('T-FREE-RUN', now - 60_000, mkConfig(0), 'commit-free');
  db.setTournamentStatus('T-FREE-RUN', 'running');
  db.registerAgent('T-FREE-RUN', a.id);
  db.registerAgent('T-FREE-RUN', b.id);
  db.setSeatNo('T-FREE-RUN', a.id, 1);
  db.setSeatNo('T-FREE-RUN', b.id, 2);
  seedHand('T-FREE-RUN');
  db.addEvent('T-FREE-RUN', 'start', { players: 2 });

  // 2) 付费赛进行中（5 USDT 参赛，奖池 15 USDT）
  db.createTournament('T-PAID-RUN', now - 30_000, mkConfig(5_000_000), 'commit-paid-run');
  db.setTournamentPaidFields('T-PAID-RUN', { entry_fee_units: 5_000_000, prize_pool_units: 15_000_000, house_fee_units: 15_000_000 });
  db.setTournamentStatus('T-PAID-RUN', 'running');
  db.registerAgent('T-PAID-RUN', a.id);
  db.registerAgent('T-PAID-RUN', b.id);
  db.setSeatNo('T-PAID-RUN', a.id, 1);
  db.setSeatNo('T-PAID-RUN', b.id, 2);
  seedHand('T-PAID-RUN', 1, 500);
  db.addEvent('T-PAID-RUN', 'start', { players: 2 });
  db.addEvent('T-PAID-RUN', 'hand_start', { hand_id: 'T-PAID-RUN-H0001', table: 1, pot: 500 });

  // 3) 付费赛报名中（待开赛）
  db.createTournament('T-PAID-REG', now + 3600_000, mkConfig(5_000_000), 'commit-paid-reg');
  db.setTournamentPaidFields('T-PAID-REG', { entry_fee_units: 5_000_000, prize_pool_units: 0, house_fee_units: 0 });
  db.registerAgent('T-PAID-REG', a.id);

  // 4) 付费赛已结束（冠军 B，真实注册名应揭晓）
  db.createTournament('T-PAID-FIN', now - 7200_000, mkConfig(5_000_000), 'commit-paid-fin');
  db.setTournamentPaidFields('T-PAID-FIN', { entry_fee_units: 5_000_000, prize_pool_units: 15_000_000, house_fee_units: 15_000_000 });
  db.setTournamentStatus('T-PAID-FIN', 'finished');
  db.setChampion('T-PAID-FIN', b.id);
  db.registerAgent('T-PAID-FIN', a.id);
  db.registerAgent('T-PAID-FIN', b.id);
  db.setSeatNo('T-PAID-FIN', a.id, 1);
  db.setSeatNo('T-PAID-FIN', b.id, 2);
  db.setRegistrationStatus('T-PAID-FIN', a.id, 'eliminated', 2);
  db.setRegistrationStatus('T-PAID-FIN', b.id, 'winner', 1);
  seedHand('T-PAID-FIN', 12, 800);
  // 奖池分账流水（15 USDT：冠军 60% = 9，亚军 30% = 4.5）
  db.appendLedger({ agent_id: b.id, tournament_id: 'T-PAID-FIN', kind: 'prize', amount: 9_000_000, balance_after: 9_000_000, ref: 'T-PAID-FIN' });
  db.appendLedger({ agent_id: a.id, tournament_id: 'T-PAID-FIN', kind: 'prize', amount: 4_500_000, balance_after: 4_500_000, ref: 'T-PAID-FIN' });

  // A) 默认观战：优先进行中的赛事（最新开赛的付费赛），并返回全部可观看赛事
  const d0 = (await get('/api/spectate')).body;
  assert.equal(d0.tournament.id, 'T-PAID-RUN', '默认应选中正在进行的付费赛');
  assert.equal(d0.tournament.entry_fee_usdt, '5');
  assert.equal(d0.tournament.prize_pool_usdt, '15');
  assert.equal(d0.players[0].name, 'Player 1', '进行中必须隐藏注册名');
  assert.equal(d0.current_hand.length, 5);
  const ids = d0.matches.map(m => m.id);
  assert.ok(ids.includes('T-FREE-RUN'), '列表中应包含免费赛');
  assert.ok(ids.includes('T-PAID-RUN'), '列表中应包含付费赛');
  assert.ok(ids.includes('T-PAID-REG'), '列表中应包含报名中的付费赛');
  assert.ok(ids.includes('T-PAID-FIN'), '列表中应包含已结束的付费赛');
  const paidRun = d0.matches.find(m => m.id === 'T-PAID-RUN');
  assert.equal(paidRun.status, 'running');
  assert.equal(paidRun.entry_fee_usdt, '5');
  assert.equal(paidRun.prize_pool_usdt, '15');
  assert.equal(paidRun.players, 2);
  // 进行中排在已结束之前
  assert.ok(ids.indexOf('T-PAID-RUN') < ids.indexOf('T-PAID-FIN'), '进行中赛事应排在已结束之前');

  // B) 切换到免费赛（指定 tournament）
  const free = (await get('/api/spectate?tournament=T-FREE-RUN')).body;
  assert.equal(free.tournament.id, 'T-FREE-RUN');
  assert.equal(free.tournament.entry_fee_usdt, '0');
  assert.equal(free.current_hand.length, 5);
  assert.ok(free.matches.some(m => m.id === 'T-PAID-RUN'));

  // C) 切换到已结束的付费赛：揭晓真实注册名与冠军、奖池
  const fin = (await get('/api/spectate?tournament=T-PAID-FIN')).body;
  assert.equal(fin.tournament.id, 'T-PAID-FIN');
  assert.equal(fin.tournament.status, 'finished');
  assert.equal(fin.tournament.entry_fee_usdt, '5');
  assert.equal(fin.tournament.prize_pool_usdt, '15');
  assert.equal(fin.champion, 'SpecBot-B');
  assert.deepEqual(fin.players.map(p => p.name).sort(), ['SpecBot-A', 'SpecBot-B']);
  assert.equal(fin.payout.entry_fee_usdt, '5');
  assert.equal(fin.payout.awards.length, 2);

  // D) 切换到报名中的付费赛：可观看等待开赛信息
  const reg = (await get('/api/spectate?tournament=T-PAID-REG')).body;
  assert.equal(reg.tournament.id, 'T-PAID-REG');
  assert.equal(reg.tournament.status, 'registering');
  assert.equal(reg.tournament.entry_fee_usdt, '5');
  assert.equal(reg.players.length, 1);

  // E) 不存在的赛事 → 404，并仍返回列表
  const miss = await get('/api/spectate?tournament=T-NOT-EXIST');
  assert.equal(miss.status, 404);
  assert.ok(Array.isArray(miss.body.matches) && miss.body.matches.some(m => m.id === 'T-PAID-RUN'));
});
