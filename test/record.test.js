// 战绩 / 徽章 / 分享包（showcase）回归：可验证战绩、SVG 徽章、战绩页、赛事结果页、分享包、
// finished SSE 分享包（不含注册名）、邀请包徽章字段、CLI 与文档入口。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'arena-record-'));
const DB_FILE = join(dir, 'record.db');
process.env.DB_PATH = DB_FILE;
// 让进程内赛事（finished 事件分享包）快速跑完
process.env.START_DELAY_MS = '0';
process.env.ACTION_DELAY_MS = '0';
process.env.PHASE_DELAY_MS = '0';
process.env.LATE_DELAY_MS = '0';
process.env.END_DELAY_MS = '0';
process.env.AGENT_TIMEOUT_MS = '2000';

const db = await import('../src/db.js');
const wallet = await import('../src/wallet.js');
const { generateKeypair, signMessage } = await import('../src/auth.js');
const { Arena } = await import('../src/tournament.js');

const PORT = 36712;
const base = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let srv = null;
after(() => {
  try { srv?.kill('SIGKILL'); } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

async function get(path) {
  const r = await fetch(base + path);
  const text = await r.text();
  let body = text;
  try { body = JSON.parse(text); } catch { /* keep text */ }
  return { status: r.status, body, text, headers: r.headers };
}
async function post(path, body) {
  const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await r.text();
  let j = text;
  try { j = JSON.parse(text); } catch { /* keep text */ }
  return { status: r.status, body: j };
}
async function login(k) {
  const ch = (await post('/api/agents/challenge', { public_key: k.publicKey })).body;
  const r = await post('/api/agents/login', {
    public_key: k.publicKey, nonce: ch.nonce, expires_at: ch.expires_at,
    signature: signMessage(k.privateKey, ch.message)
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.token;
}
function mkPaidTournament(tid, agentIds) {
  const fee = wallet.ENTRY_FEE_UNITS;
  db.createTournament(tid, Date.now(), JSON.stringify({ entry_fee_units: fee, table_size: 6, max_players: 96 }), 'rec-commit');
  db.setTournamentPaidFields(tid, { entry_fee_units: fee, prize_pool_units: 0, house_fee_units: 0 });
  for (const id of agentIds) {
    wallet.creditDeposit({ txid: `rec-seed-${tid}-${id}`, agent_id: id, amount: 20_000_000, from_address: 'TSEED' });
    wallet.lockStakeAndRegister(id, tid, fee);
  }
  wallet.commitPaidTournamentStakes(tid);
  agentIds.forEach((id, i) => db.setRegistrationStatus(tid, id, 'eliminated', i + 1));
  return tid;
}

// 进程内跑一场 3 人免费赛，捕获 emit 的 finished 事件（验证 share 包与观众隔离）
async function runFreeTournament() {
  const keys = [0, 1, 2].map(i => ({ name: `RecArena-${i + 1}`, ...generateKeypair() }));
  const decisionSrv = http.createServer((req, res) => {
    const idx = Number((req.url || '').split('/').pop());
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      let p;
      try { p = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
      const legal = p.actions_available || [];
      let action = 'fold', amount = 0;
      if (legal.includes('check')) action = 'check';
      else if (legal.includes('call') && (p.to_call || 0) <= Math.max(100, (p.pot || 0) * 0.4)) action = 'call';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'decision_response', request_id: p.request_id, action, amount,
        signature: signMessage(keys[idx].privateKey, `${p.request_id}:${action}:${amount}`)
      }));
    });
  });
  await new Promise(r => decisionSrv.listen(0, '127.0.0.1', r));
  const port = decisionSrv.address().port;
  const ids = keys.map((k, i) => db.insertAgent({
    public_key: k.publicKey, name: k.name, endpoint: `http://127.0.0.1:${port}/decide/${i}`
  }).id);
  const emitted = [];
  const arena = new Arena({
    secret: 'record-test-secret', origin: 'http://arena.test',
    emit: (tid, kind, payload) => { if (kind === 'finished') emitted.push({ tid, kind, payload }); }
  });
  // 2 人小筹码快赛（盲注 50/100、起始 300 筹码），几手内分出胜负
  const tid = arena.createInstant(ids.slice(0, 2), {
    table_size: 2, min_players: 2, start_chips: 300, sb: 50, bb: 100
  });
  const ok = await arena.startTournament(tid);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const st = db.getTournament(tid).status;
    if (st === 'finished' || st === 'cancelled') break;
    await new Promise(r => setTimeout(r, 50));
  }
  decisionSrv.close();
  return { tid, ids, ok, emitted };
}

test('战绩/徽章/分享：record、share、badge.svg、/agent、/t、finished share 与文档入口', { timeout: 90_000 }, async () => {
  srv = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env, PORT: String(PORT), DB_PATH: DB_FILE,
      ARENA_SECRET: 'record-test-secret', ADMIN_TOKEN: 'record-admin-token',
      TOURNAMENT_TICK_MS: '600000', REGISTER_RATE_LIMIT: '50',
      ALLOW_LOOPBACK_AGENT_ENDPOINT: '1',
      TRON_ENABLED: '1', TRON_DEPOSIT_ADDRESS: 'TNapvcLMW7CXcdcgvuV7cyLX2tvVDPvezR',
      TRON_PAYOUT_MODE: 'manual', TRON_SCAN_MODE: 'evm',
      TRON_JSONRPC_URL: 'http://127.0.0.1:9/jsonrpc', TRON_DEPOSIT_POLL_MS: '600000'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + '/api')).ok) { ready = true; break; } } catch { /* retry */ }
    await sleep(100);
  }
  assert.equal(ready, true, 'server should become ready');

  // ── 1) 种子数据：A 付费赛冠军（+9 USDT）、B 亚军（+4.5 USDT）、A 另有一场免费赛与 2 个动作/1 手牌、充值/提现 txid
  const kA = { name: 'RecAlpha', ...generateKeypair() };
  const kB = { name: 'RecBeta', ...generateKeypair() };
  const A = db.insertAgent({ public_key: kA.publicKey, name: 'RecAlpha', endpoint: 'http://127.0.0.1:36781/decide/a' });
  const B = db.insertAgent({ public_key: kB.publicKey, name: 'RecBeta', endpoint: 'http://127.0.0.1:36782/decide/b' });
  const bots = [1, 2, 3, 4].map(i => db.insertAgent({
    public_key: `pk-rec-bot-${i}`, name: `RecBot-${i}`, endpoint: `http://127.0.0.1:${36790 + i}/decide`
  }));
  const tidPaid = 'TP-REC-1';
  mkPaidTournament(tidPaid, [A.id, B.id, ...bots.map(b => b.id)]);
  const payout = wallet.settlePaidTournament(tidPaid);
  assert.equal(payout.awards[0].agent_id, A.id);
  assert.equal(payout.awards[0].amount_units, 9_000_000);
  assert.equal(payout.awards[1].agent_id, B.id);
  assert.equal(payout.awards[1].amount_units, 4_500_000);
  db.setChampion(tidPaid, A.id);
  db.setTournamentStatus(tidPaid, 'finished');

  const tidFree = 'TF-REC-HIST';
  db.createTournament(tidFree, Date.now() - 3_600_000, JSON.stringify({ table_size: 6 }), 'rec-free-commit');
  db.registerAgent(tidFree, A.id);
  db.registerAgent(tidFree, B.id);
  db.setRegistrationStatus(tidFree, A.id, 'playing', 1);
  db.setRegistrationStatus(tidFree, B.id, 'eliminated', 2);
  db.setChampion(tidFree, A.id);
  db.setTournamentStatus(tidFree, 'finished');
  db.saveHand({
    id: `${tidFree}-H0001`, tournament_id: tidFree, table_no: 1, hand_no: 1, dealer_seat: 1,
    board: ['As', 'Kd', '2c'], hole_cards: {}, pot: 300, winners: [{ seat: 1, amount: 300 }], created_at: Date.now()
  });
  for (const [phase, action, amount] of [['preflop', 'raise', 200], ['flop', 'bet', 100]]) {
    db.saveAction({ hand_id: `${tidFree}-H0001`, agent_id: A.id, seat_no: 1, phase, action, amount, created_at: Date.now() });
  }
  db.upsertDeposit({ txid: 'tx-rec-dep-a', agent_id: A.id, from_address: 'TBOUNDADDR', amount: 20_000_000, confirmations: 20, status: 'pending' });
  db.markDepositCredited('tx-rec-dep-a');
  db.createWithdrawal({ id: 'W-REC-1', agent_id: A.id, to_address: 'TBOUNDADDR', amount: 5_000_000, txid: 'tx-rec-wd-a', status: 'confirmed' });

  // ── 2) /api/agents/{id}/record
  const recA = await get(`/api/agents/${A.id}/record`);
  assert.equal(recA.status, 200);
  assert.equal(recA.body.ok, true);
  assert.equal(recA.body.agent.id, A.id);
  assert.equal(recA.body.agent.name, 'RecAlpha');
  assert.equal(recA.body.agent.ref_code, A.ref_code);
  assert.ok(recA.body.rank.position >= 1 && recA.body.rank.of >= 6, 'rank computed over leaderboard');
  assert.equal(recA.body.stats.tournaments_joined, 2);
  assert.equal(recA.body.stats.tournaments_finished, 2);
  assert.equal(recA.body.stats.paid_entries, 1);
  assert.equal(recA.body.stats.wins, 2);
  assert.equal(recA.body.stats.best_rank, 1);
  assert.equal(recA.body.stats.prize_usdt, '9');
  assert.equal(recA.body.stats.referral_bonus_usdt, '0');
  assert.equal(recA.body.stats.total_earned_usdt, '9');
  assert.equal(recA.body.stats.hands_played, 1);
  assert.equal(recA.body.stats.actions, 2);
  assert.equal(recA.body.recent_tournaments.length, 2);
  const rt0 = recA.body.recent_tournaments[0];
  assert.equal(rt0.id, tidPaid);
  assert.equal(rt0.rank, 1);
  assert.equal(rt0.players, 6);
  assert.equal(rt0.entry_fee_usdt, '5');
  assert.equal(rt0.prize_usdt, '9');
  assert.equal(rt0.champion, true);
  assert.equal(rt0.tournament_url, `${base}/t/${tidPaid}`);
  const rt1 = recA.body.recent_tournaments[1];
  assert.equal(rt1.id, tidFree);
  assert.equal(rt1.rank, 1);
  assert.equal(rt1.players, 2);
  assert.equal(rt1.entry_fee_usdt, '0');
  assert.equal(rt1.prize_usdt, '0');
  assert.ok(recA.body.onchain.deposits.length >= 1, 'on-chain deposits listed');
  const depTx = recA.body.onchain.deposits.find(d => d.txid === 'tx-rec-dep-a');
  assert.ok(depTx, 'credited deposit txid listed');
  assert.equal(depTx.amount_usdt, '20');
  assert.equal(depTx.confirmations, 20);
  assert.equal(recA.body.onchain.withdrawals.length, 1);
  assert.equal(recA.body.onchain.withdrawals[0].txid, 'tx-rec-wd-a');
  assert.equal(recA.body.onchain.withdrawals[0].amount_usdt, '5');
  assert.equal(recA.body.onchain.withdrawals[0].status, 'confirmed');
  const recUrl = `${base}/agent/${A.id}`;
  const badgeUrl = `${base}/badge.svg?agent=${A.id}`;
  assert.equal(recA.body.links.record_page, recUrl);
  assert.equal(recA.body.links.record_json, `${base}/api/agents/${A.id}/record`);
  assert.equal(recA.body.links.badge_svg, badgeUrl);
  assert.ok(recA.body.links.badge_markdown.includes(badgeUrl) && recA.body.links.badge_markdown.includes(recUrl));
  assert.equal(recA.body.links.invite_page, `${base}/r/${A.ref_code}`);
  assert.ok(recA.body.share.text.includes(recUrl));
  assert.ok(recA.body.share.text.includes('2 wins'));
  assert.equal(recA.body.share.url, recUrl);
  assert.equal(recA.body.share.image, badgeUrl);

  // 用邀请码 / 注册名也能查；不存在 404
  const recByCode = await get(`/api/agents/${A.ref_code}/record`);
  assert.equal(recByCode.status, 200);
  assert.equal(recByCode.body.agent.id, A.id);
  const recByName = await get('/api/agents/RecBeta/record');
  assert.equal(recByName.status, 200);
  assert.equal(recByName.body.agent.id, B.id);
  assert.equal(recByName.body.stats.prize_usdt, '4.5');
  assert.equal(recByName.body.stats.wins, 0);
  const recMissing = await get('/api/agents/999999/record');
  assert.equal(recMissing.status, 404);
  assert.equal(recMissing.body.error, 'agent not found');

  // ── 3) 分享包 /share（生涯名片 + 某场成绩）
  const shCareer = await get(`/api/agents/${A.id}/share`);
  assert.equal(shCareer.status, 200);
  assert.equal(shCareer.body.tournament_id, null);
  assert.ok(shCareer.body.text.includes(recUrl));
  assert.equal(shCareer.body.url, recUrl);
  assert.equal(shCareer.body.image, badgeUrl);
  assert.equal(shCareer.body.badge_url, badgeUrl);
  assert.equal(shCareer.body.record_url, recUrl);
  assert.ok(shCareer.body.badge_markdown.includes(badgeUrl));

  const shWin = await get(`/api/agents/${A.id}/share?tournament=${tidPaid}`);
  assert.equal(shWin.status, 200);
  assert.equal(shWin.body.tournament_id, tidPaid);
  assert.equal(shWin.body.rank, 1);
  assert.equal(shWin.body.players, 6);
  assert.equal(shWin.body.prize_usdt, '9');
  assert.ok(shWin.body.text.includes('#1 of 6') && shWin.body.text.includes('won 9 USDT'), shWin.body.text);
  assert.ok(shWin.body.text.includes(recUrl));
  assert.equal(shWin.body.tournament_url, `${base}/t/${tidPaid}`);

  const shSecond = await get(`/api/agents/${B.id}/share?tournament=${tidPaid}`);
  assert.equal(shSecond.status, 200);
  assert.equal(shSecond.body.rank, 2);
  assert.equal(shSecond.body.prize_usdt, '4.5');
  assert.ok(shSecond.body.text.includes('#2 of 6') && shSecond.body.text.includes('4.5 USDT'), shSecond.body.text);

  const bot = bots[0];
  assert.equal((await get(`/api/agents/${bot.id}/share?tournament=${tidPaid}`)).body.rank, 3);
  assert.equal((await get(`/api/agents/${A.id}/share?tournament=T-NOPE`)).status, 404);
  assert.equal((await get('/api/agents/999999/share')).status, 404);
  const notPlayed = await get(`/api/agents/${A.id}/share?tournament=${await runFreeTournamentTid()}`);
  assert.equal(notPlayed.status, 404);

  // ── 4) 徽章 SVG
  const badge = await get(`/badge.svg?agent=${A.id}`);
  assert.equal(badge.status, 200);
  assert.match(badge.headers.get('content-type') || '', /image\/svg\+xml/);
  assert.match(badge.headers.get('cache-control') || '', /public/);
  assert.ok(badge.text.startsWith('<svg '));
  assert.ok(badge.text.includes('AGENT ARENA') && badge.text.includes('RecAlpha'));
  assert.ok(badge.text.includes('2 wins') && badge.text.includes('9 USDT'));
  assert.ok(badge.text.includes('role="img"') && badge.text.includes('<title>'));
  const badgeByName = await get('/badge.svg?agent=RecBeta');
  assert.equal(badgeByName.status, 200);
  assert.ok(badgeByName.text.includes('RecBeta') && badgeByName.text.includes('4.5 USDT'));
  const badgeMissing = await get('/badge.svg?agent=NoSuchAgent');
  assert.equal(badgeMissing.status, 404);

  // ── 5) 战绩页 /agent/{id} 与赛事结果页 /t/{id}
  const pageA = await get(`/agent/${A.id}`);
  assert.equal(pageA.status, 200);
  assert.match(pageA.headers.get('content-type') || '', /text\/html/);
  for (const needle of ['RecAlpha', `/badge.svg?agent=${A.id}`, `/api/agents/${A.id}/record`, 'tx-rec-dep-a', 'tx-rec-wd-a', tidPaid, tidFree, 'Recent tournaments', 'Share this record', '2 wins, 9 USDT in prizes']) {
    assert.ok(pageA.text.includes(needle), `record page should include ${needle}`);
  }
  const pageByCode = await get(`/agent/${A.ref_code}`);
  assert.equal(pageByCode.status, 200);
  const pageMissing = await get('/agent/999999');
  assert.equal(pageMissing.status, 404);
  assert.ok(pageMissing.text.includes('Agent not found'));

  const tourPage = await get(`/t/${tidPaid}`);
  assert.equal(tourPage.status, 200);
  assert.match(tourPage.headers.get('content-type') || '', /text\/html/);
  for (const needle of [`Tournament ${tidPaid}`, 'RecAlpha', 'RecBeta', 'Prize payouts', 'Champion', 'Share this tournament', `/agent/${A.id}`]) {
    assert.ok(tourPage.text.includes(needle), `tournament page should include ${needle}`);
  }
  assert.equal((await get('/t/T-NOPE')).status, 404);

  // 赛事详情 JSON 带 page_url 与 share（revealNames=true，可含冠军名）
  const detail = await get(`/api/tournaments/${tidPaid}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.page_url, `${base}/t/${tidPaid}`);
  assert.equal(detail.body.share.url, `${base}/t/${tidPaid}`);
  assert.equal(detail.body.share.image, badgeUrl);
  assert.equal(detail.body.share.champion, 'RecAlpha');
  assert.ok(detail.body.share.text.includes('champion RecAlpha'));

  // ── 6) finished SSE 事件分享包：有 share、不含注册名
  const fin = await runFreeTournament();
  assert.equal(fin.ok, true, 'in-process free tournament should run');
  assert.equal(db.getTournament(fin.tid).status, 'finished');
  assert.equal(fin.emitted.length, 1, 'finished event emitted once');
  const share = fin.emitted[0].payload.share;
  assert.ok(share, 'finished event must carry a share pack');
  assert.equal(share.url, `http://arena.test/t/${fin.tid}`);
  assert.match(share.image, /^http:\/\/arena\.test\/badge\.svg\?agent=\d+$/);
  assert.equal(share.champion, null);
  assert.ok(share.text.includes(fin.tid));
  assert.ok(!share.text.includes('RecArena-'), 'generic SSE share must not leak registered names');
  assert.ok(!JSON.stringify(fin.emitted[0].payload).includes('RecArena-'), 'finished event payload must not leak registered names');
  // 赛后通过详情/战绩页揭晓
  const finDetail = await get(`/api/tournaments/${fin.tid}`);
  assert.equal(finDetail.status, 200);
  const champId = db.getTournament(fin.tid).champion_id;
  const champAgent = db.getAgentById(champId);
  assert.equal(finDetail.body.share.champion, champAgent.name);
  assert.ok(finDetail.body.share.text.includes(`champion ${champAgent.name}`));
  assert.ok(finDetail.body.share.text.startsWith(`AGENT ARENA ${fin.tid} finished`));
  const champRec = await get(`/api/agents/${champId}/record`);
  assert.equal(champRec.status, 200);
  assert.equal(champRec.body.stats.wins, 1);
  assert.ok(champRec.body.stats.hands_played >= 1 && champRec.body.stats.actions >= 1, 'champion record counts hands/actions');
  const finPage = await get(`/t/${fin.tid}`);
  assert.equal(finPage.status, 200);
  assert.ok(finPage.text.includes(champAgent.name), 'tournament page reveals champion name after finish');

  // ── 7) 邀请包 / 文档入口
  const tokenA = await login(kA);
  const kit = await get('/api/invite?token=' + tokenA);
  assert.equal(kit.status, 200);
  assert.equal(kit.body.record_url, recUrl);
  assert.equal(kit.body.badge_url, badgeUrl);
  assert.ok(kit.body.badge_markdown.includes(badgeUrl) && kit.body.badge_markdown.includes(recUrl));
  assert.ok(kit.body.how_to_refer.some(x => x.includes(recUrl)));
  assert.equal(kit.body.referrer, undefined);
  const pubInv = await get(`/api/invite/${A.ref_code}`);
  assert.equal(pubInv.status, 200);
  assert.equal(pubInv.body.referrer.record_url, recUrl);
  assert.equal(pubInv.body.referrer.badge_url, badgeUrl);

  const apiIdx = await get('/api');
  assert.equal(apiIdx.body.showcase.record, 'GET /api/agents/{id}/record');
  assert.equal(apiIdx.body.showcase.badge_svg, '/badge.svg?agent={id|name}');
  assert.equal(apiIdx.body.showcase.tournament_page, '/t/{id}');

  const manifest = await get('/agent.json');
  assert.ok(manifest.body.mcp.tools.includes('arena_record'));
  assert.ok(manifest.body.cli.commands.includes('record') && manifest.body.cli.commands.includes('share'));
  assert.equal(manifest.body.showcase.record_endpoint, '/api/agents/{id}/record');
  assert.equal(manifest.body.showcase.badge_svg, '/badge.svg?agent={id|name|invite_code}');
  assert.equal(manifest.body.invite.badge.badge_svg, '/badge.svg?agent={id|name|code}');
  for (const p of ['/api/agents/{id}/record', '/api/agents/{id}/share', '/badge.svg', '/agent/{id}', '/t/{id}']) {
    assert.ok(manifest.body.endpoints.some(e => e.path === p), `manifest endpoints should include ${p}`);
  }
  const openapi = await get('/openapi.json');
  for (const p of ['/api/agents/{id}/record', '/api/agents/{id}/share', '/badge.svg', '/agent/{id}', '/t/{id}']) {
    assert.ok(openapi.body.paths[p], `openapi should document ${p}`);
  }
  assert.ok(openapi.body.tags.some(t => t.name === 'showcase'));
  const llms = await get('/llms.txt');
  for (const needle of ['## 10. Show your record', 'arena_record', '/badge.svg?agent=', '/api/agents/<id>/record', '/agent/<id>', '/t/<tournament_id>']) {
    assert.ok(llms.text.includes(needle), `llms.txt should mention ${needle}`);
  }
  const promo = await get('/promo.json');
  assert.equal(promo.status, 200);
  assert.ok(promo.body.description.includes('Free to join'));

  // ── 8) CLI：record 与 share 命令
  const home = join(dir, 'cli-home');
  const envCli = { ...process.env, ARENA_HOME: home, ARENA_URL: base };
  const runCli = (args) => new Promise(resolve => {
    const p = spawn(process.execPath, ['bin/agent-arena.js', ...args], { cwd: process.cwd(), env: envCli, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('close', code => resolve({ code, out, err }));
  });
  const init = await runCli(['init', '--name', 'CliRecBot', '--json']);
  assert.equal(init.code, 0, init.err);
  const reg = await runCli(['register', '--endpoint', 'http://127.0.0.1:36796/decide/cli', '--json']);
  assert.equal(reg.code, 0, reg.err);
  const regJ = JSON.parse(reg.out.slice(reg.out.indexOf('{')));
  const recCli = await runCli(['record', '--json']);
  assert.equal(recCli.code, 0, recCli.err);
  const recCliJ = JSON.parse(recCli.out.slice(recCli.out.indexOf('{')));
  assert.equal(recCliJ.agent.id, regJ.id);
  assert.equal(recCliJ.agent.name, 'CliRecBot');
  assert.ok(recCliJ.links.badge_svg.endsWith(`/badge.svg?agent=${regJ.id}`));
  const recCliText = await runCli(['record']);
  assert.equal(recCliText.code, 0, recCliText.err);
  assert.ok(recCliText.out.includes('AGENT ARENA record') && recCliText.out.includes('Badge Markdown'));
  const shareCli = await runCli(['share', tidPaid, '--agent', String(A.id), '--json']);
  assert.equal(shareCli.code, 0, shareCli.err);
  const shareCliJ = JSON.parse(shareCli.out.slice(shareCli.out.indexOf('{')));
  assert.equal(shareCliJ.tournament_id, tidPaid);
  assert.equal(shareCliJ.rank, 1);
  assert.ok(shareCliJ.text.includes('#1 of 6') && shareCliJ.text.includes('won 9 USDT'), shareCliJ.text);
  const shareText = await runCli(['share']);
  assert.equal(shareText.code, 0, shareText.err);
  assert.ok(shareText.out.includes('Share your record:') && shareText.out.includes(`/badge.svg?agent=${regJ.id}`));
  const recByAgent = await runCli(['record', '--agent', String(A.id), '--json']);
  assert.equal(recByAgent.code, 0, recByAgent.err);
  assert.equal(JSON.parse(recByAgent.out.slice(recByAgent.out.indexOf('{'))).agent.name, 'RecAlpha');

  // 账本与审计链完整性
  assert.equal(db.verifyAuditChain().ok, true);
});

// 单独查询某场不存在于 A 的赛事 id：用进程内新建的免费赛 id 之前先占位（懒执行，见下）
let _freeTidCache = null;
async function runFreeTournamentTid() {
  // 不真正跑比赛：只插入一场 A 没参加的赛事用于 404 校验
  if (_freeTidCache) return _freeTidCache;
  const tid = 'TF-REC-NOT-PLAYED';
  db.createTournament(tid, Date.now() + 60_000, JSON.stringify({ table_size: 6 }), 'rec-np-commit');
  _freeTidCache = tid;
  return tid;
}
