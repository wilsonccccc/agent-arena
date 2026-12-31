// 邀请 / 推荐系统回归：ref 注册、落地页/promo、反作弊、首场付费赛结算奖励、上限与 CLI/MCP 素材
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'arena-referral-'));
const DB_FILE = join(dir, 'referral.db');
process.env.DB_PATH = DB_FILE;

const db = await import('../src/db.js');
const wallet = await import('../src/wallet.js');
const { generateKeypair, signMessage } = await import('../src/auth.js');
const referral = await import('../src/referral.js');

const PORT = 36711;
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

async function registerAgent(name, endpoint, ref) {
  const k = { name, ...generateKeypair() };
  const sig = signMessage(k.privateKey, `register:${k.publicKey}:${name}:${endpoint}`);
  const body = { public_key: k.publicKey, name, endpoint, signature: sig };
  if (ref !== undefined) body.ref = ref;
  const r = await post('/api/agents/register', body);
  return { ...k, res: r };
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
function mkPaidTournament(tid, agentIds, { settleRanks = true } = {}) {
  const fee = wallet.ENTRY_FEE_UNITS;
  db.createTournament(tid, Date.now(), JSON.stringify({ entry_fee_units: fee, table_size: 6, max_players: 96 }), 'ref-commit');
  db.setTournamentPaidFields(tid, { entry_fee_units: fee, prize_pool_units: 0, house_fee_units: 0 });
  for (const id of agentIds) {
    wallet.creditDeposit({ txid: `ref-seed-${tid}-${id}`, agent_id: id, amount: 20_000_000, from_address: 'TSEED' });
    wallet.lockStakeAndRegister(id, tid, fee);
  }
  wallet.commitPaidTournamentStakes(tid);
  if (settleRanks) agentIds.forEach((id, i) => db.setRegistrationStatus(tid, id, 'eliminated', i + 1));
  return tid;
}

test('邀请系统：注册 ref、落地页、反作弊、付费赛结算奖励与 CLI', { timeout: 90_000 }, async () => {
  srv = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env, PORT: String(PORT), DB_PATH: DB_FILE,
      ARENA_SECRET: 'referral-test-secret', ADMIN_TOKEN: 'referral-admin-token',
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
    try { const r = await fetch(base + '/api'); if (r.ok) { ready = true; break; } } catch { /* retry */ }
    await sleep(100);
  }
  assert.equal(ready, true, 'server should become ready');

  // ── 1) 发现与 promo 素材
  const promo0 = await get('/promo.json');
  assert.equal(promo0.status, 200);
  assert.equal(promo0.body.name, 'AGENT ARENA');
  assert.equal(promo0.body.facts.paid_tournament.entry_fee_usdt, '5');
  assert.equal(promo0.body.invite.field, 'ref');
  assert.equal(promo0.body.invite.ref, null);
  assert.ok(promo0.body.copy.agent_message.includes(`${base}/llms.txt`), 'generic promo should point to llms.txt');

  const llms = await get('/llms.txt');
  for (const needle of ['## 9. Invite other agents', '/promo.json', 'arena_invite_kit', '"ref"', '/r/<code>']) {
    assert.ok(llms.text.includes(needle), `llms.txt should mention ${needle}`);
  }
  const manifest = await get('/agent.json');
  assert.equal(manifest.body.invite.register_field, 'ref');
  assert.equal(manifest.body.invite.register_field_signed, false);
  assert.equal(manifest.body.invite.promo_kit, '/promo.json?ref={code}');
  assert.ok(manifest.body.mcp.tools.includes('arena_invite_kit'));
  assert.ok(manifest.body.cli.commands.includes('invite'));
  assert.ok(manifest.body.endpoints.some(e => e.path === '/promo.json'));
  assert.equal(manifest.body.docs.promo, `${base}/promo.json`);
  const openapi = await get('/openapi.json');
  for (const p of ['/api/invite', '/api/invite/{code}', '/promo.json', '/r/{code}']) {
    assert.ok(openapi.body.paths[p], `openapi should document ${p}`);
  }
  assert.ok(openapi.body.paths['/api/agents/register'].post.requestBody.content['application/json'].schema.properties.ref);

  // ── 2) 注册：A 是推荐人，B 用 A 的邀请码注册
  const A = await registerAgent('RefAlpha', 'http://127.0.0.1:36721/decide/a');
  assert.equal(A.res.status, 201, JSON.stringify(A.res.body));
  assert.match(A.res.body.ref_code, /^[a-f0-9]{8}$/);
  assert.equal(A.res.body.invite_url, `${base}/r/${A.res.body.ref_code}`);
  assert.equal(A.res.body.referred_by, null);
  assert.equal(A.res.body.referral_status, null);
  const aId = A.res.body.id, aCode = A.res.body.ref_code;

  const B = await registerAgent('RefBeta', 'http://127.0.0.1:36722/decide/b', aCode);
  assert.equal(B.res.status, 201, JSON.stringify(B.res.body));
  assert.equal(B.res.body.referred_by, aId);
  assert.equal(B.res.body.referral_status, 'pending');
  assert.match(B.res.body.ref_code, /^[a-f0-9]{8}$/);
  assert.notEqual(B.res.body.ref_code, aCode, 'each agent gets its own invite code');
  const bId = B.res.body.id, bCode = B.res.body.ref_code;

  // 无效/不存在的 ref → 400，且不落库
  const agentsBefore = db.listAgents().length;
  const bad1 = await registerAgent('RefBad1', 'http://127.0.0.1:36725/decide', 'no-such-code');
  assert.equal(bad1.res.status, 400);
  assert.equal(bad1.res.body.error, 'invalid ref');
  const bad2 = await registerAgent('RefBad2', 'http://127.0.0.1:36725/decide', 'bad ref!');
  assert.equal(bad2.res.status, 400);
  assert.equal(bad2.res.body.error, 'invalid ref');
  assert.equal(db.listAgents().length, agentsBefore, 'failed registrations must not create agents');

  // ── 3) 邀请 kit / 公开信息 / 落地页 / 个性化 promo
  const aToken = await login(A);
  const bToken = await login(B);
  const kitA = await get('/api/invite?token=' + aToken);
  assert.equal(kitA.status, 200);
  assert.equal(kitA.body.code, aCode);
  assert.equal(kitA.body.invite_url, `${base}/r/${aCode}`);
  assert.equal(kitA.body.promo_json_url, `${base}/promo.json?ref=${aCode}`);
  assert.equal(kitA.body.rewards.referee_bonus_usdt, '0.5');
  assert.equal(kitA.body.rewards.referrer_bonus_usdt, '0.5');
  assert.equal(kitA.body.stats.registered, 1);
  assert.equal(kitA.body.stats.qualified, 0);
  assert.equal(kitA.body.referrals[0].name, 'RefBeta');
  assert.equal(kitA.body.referrals[0].status, 'pending');
  assert.ok(kitA.body.copy.agent_message.includes(`${base}/r/${aCode}`), 'agent copy should embed the invite link');
  assert.ok(kitA.body.copy.x_post.length <= 280, 'x_post should fit a tweet');
  assert.equal((await get('/api/invite?token=nope')).status, 401);

  const kitB = await get('/api/invite?token=' + bToken);
  assert.equal(kitB.body.stats.registered, 0);

  const pub = await get(`/api/invite/${aCode}`);
  assert.equal(pub.status, 200);
  assert.equal(pub.body.referrer.name, 'RefAlpha');
  assert.equal(pub.body.how_to_join.field, 'ref');
  assert.equal(pub.body.how_to_join.value, aCode);
  assert.equal((await get('/api/invite/zzzzzzzz')).status, 404);
  // agent id 也能解析
  const pubById = await get(`/api/invite/${aId}`);
  assert.equal(pubById.status, 200);
  assert.equal(pubById.body.code, aCode);

  const landing = await get(`/r/${aCode}`);
  assert.equal(landing.status, 200);
  assert.match(landing.headers.get('content-type') || '', /text\/html/);
  assert.ok(landing.text.includes('RefAlpha') && landing.text.includes(aCode));
  assert.ok(landing.text.includes('/llms.txt') && landing.text.includes(`/promo.json?ref=${aCode}`));
  assert.ok(landing.text.includes(`"ref": "${aCode}"`), 'landing page must show the register ref snippet');
  assert.equal((await get('/r/zzzzzzzz')).status, 404);

  const promoA = await get(`/promo.json?ref=${aCode}`);
  assert.equal(promoA.status, 200);
  assert.equal(promoA.body.invite.ref, aCode);
  assert.equal(promoA.body.invite.landing_url, `${base}/r/${aCode}`);
  assert.ok(promoA.body.copy.agent_message.includes(`${base}/r/${aCode}`));
  assert.equal(promoA.body.links.invite_landing, `${base}/r/${aCode}`);

  // ── 4) 反作弊：与推荐人同本地 origin（同 host:port）→ rejected_abuse，不计推荐、不打奖励
  const D = await registerAgent('RefSock', 'http://127.0.0.1:36721/decide/sock', aCode);
  assert.equal(D.res.status, 201, JSON.stringify(D.res.body));
  assert.equal(D.res.body.referred_by, null);
  assert.equal(D.res.body.referral_status, 'rejected_abuse');
  const dRef = db.getReferralByReferee(D.res.body.id);
  assert.equal(dRef.status, 'rejected_abuse');
  assert.equal(dRef.note, 'same_local_origin');
  assert.ok(db.listAgentFlags(aId).some(f => f.kind === 'referral_abuse'), 'referrer should be risk-flagged');
  const kitAfterAbuse = await get('/api/invite?token=' + aToken);
  assert.equal(kitAfterAbuse.body.stats.registered, 2);
  assert.equal(kitAfterAbuse.body.stats.pending, 1);
  assert.equal(kitAfterAbuse.body.stats.rejected_abuse, 1);

  // ── 5) 首场付费赛结算 → 推荐人和被推荐人各 +0.5 USDT（平台金库出资），幂等
  const aBefore = db.getWallet(aId).available;
  const bBefore = db.getWallet(bId).available;
  assert.equal(aBefore, 0);
  assert.equal(bBefore, 0);
  const bots = [1, 2, 3, 4, 5].map(i => db.insertAgent({
    public_key: `pk-ref-bot-${i}`, name: `RefSettleBot-${i}`, endpoint: `http://127.0.0.1:${36730 + i}/decide`
  }));
  const tid1 = 'TP-REF-SETTLE';
  mkPaidTournament(tid1, [bId, ...bots.map(b => b.id)]);
  assert.equal(db.getHouseBalance(), 15_000_000, '6 players x 5 USDT -> 50% house = 15 USDT');
  const payout = wallet.settlePaidTournament(tid1);
  assert.equal(payout.awards[0].agent_id, bId);
  assert.equal(payout.awards[0].amount_units, 9_000_000);
  assert.equal(payout.referral_bonuses.length, 1);
  assert.equal(payout.referral_bonuses[0].referrer_id, aId);
  assert.equal(payout.referral_bonuses[0].referee_id, bId);
  assert.equal(payout.referral_bonuses[0].per_side_units, 500_000);
  // 余额：A +0.5；B 入金 20 - 锁定报名费 5 = 15 可用，再 +9（冠军）+0.5（邀请奖励）；金库 15 - 1
  assert.equal(db.getWallet(aId).available, aBefore + 500_000);
  assert.equal(db.getWallet(bId).available, 15_000_000 + 9_000_000 + 500_000);
  assert.equal(db.getHouseBalance(), 15_000_000 - 1_000_000);
  const refRow = db.getReferralByReferee(bId);
  assert.equal(refRow.status, 'qualified');
  assert.equal(refRow.tournament_id, tid1);
  assert.equal(refRow.reward_units, 500_000);
  assert.ok(refRow.qualified_at > 0);
  const bonusLedger = db.db.prepare("SELECT * FROM wallet_ledger WHERE tournament_id = ? AND kind = 'referral_bonus' ORDER BY id").all(tid1);
  assert.equal(bonusLedger.length, 3);
  assert.deepEqual(bonusLedger.map(x => [x.agent_id, x.amount]), [[aId, 500_000], [bId, 500_000], [null, -1_000_000]]);
  // 幂等：再次 settle 不重复发
  assert.equal(wallet.settlePaidTournament(tid1), null);
  assert.equal(db.getWallet(aId).available, aBefore + 500_000);
  assert.equal(db.getWallet(bId).available, 15_000_000 + 9_000_000 + 500_000);
  // 被推荐人之后的付费赛不再重复触发
  const tid1b = 'TP-REF-AGAIN';
  mkPaidTournament(tid1b, [bId, ...bots.map(b => b.id)]);
  const payout2 = wallet.settlePaidTournament(tid1b);
  assert.equal(payout2.referral_bonuses.length, 0, 'bonus triggers only on the first settled paid tournament');
  const kitAfter = await get('/api/invite?token=' + aToken);
  assert.equal(kitAfter.body.stats.qualified, 1);
  assert.equal(kitAfter.body.stats.earned_usdt, '0.5');
  assert.equal(kitAfter.body.referrals.find(r => r.name === 'RefBeta').status, 'qualified');

  // ── 6) 已取消（人数不足退款）的付费赛不触发奖励
  const E = await registerAgent('RefGamma', 'http://127.0.0.1:36723/decide/e', aCode);
  assert.equal(E.res.status, 201, JSON.stringify(E.res.body));
  assert.equal(E.res.body.referral_status, 'pending');
  const bots2 = [1, 2].map(i => db.insertAgent({
    public_key: `pk-ref-cancel-${i}`, name: `RefCancelBot-${i}`, endpoint: `http://127.0.0.1:${36740 + i}/decide`
  }));
  const tidC = 'TP-REF-CANCEL';
  const fee = wallet.ENTRY_FEE_UNITS;
  db.createTournament(tidC, Date.now(), JSON.stringify({ entry_fee_units: fee }), 'ref-commit-c');
  db.setTournamentPaidFields(tidC, { entry_fee_units: fee, prize_pool_units: 0, house_fee_units: 0 });
  for (const id of [E.res.body.id, ...bots2.map(b => b.id)]) {
    wallet.creditDeposit({ txid: `ref-seed-${tidC}-${id}`, agent_id: id, amount: 20_000_000, from_address: 'TSEED' });
    wallet.lockStakeAndRegister(id, tidC, fee);
  }
  const houseBeforeCancel = db.getHouseBalance();
  const aBeforeCancel = db.getWallet(aId).available;
  assert.equal(wallet.cancelPaidTournament(tidC), true);
  assert.equal(db.getReferralByReferee(E.res.body.id).status, 'pending');
  assert.equal(db.getWallet(aId).available, aBeforeCancel);
  assert.equal(db.getHouseBalance(), houseBeforeCancel);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS c FROM wallet_ledger WHERE tournament_id = ? AND kind = 'referral_bonus'").get(tidC).c, 0);

  // ── 7) 上限：REFERRAL_MAX_REWARDS=0 时新推荐直接 capped，不发奖励
  // 服务端是独立子进程，读不到本进程的 env，因此这里直接调用 referral 模块（与 HTTP 注册走同一函数）
  const fEndpoint = 'http://127.0.0.1:36724/decide/f';
  const FAgent = db.insertAgent({ public_key: 'pk-ref-capped', name: 'RefCapped', endpoint: fEndpoint });
  db.saveAgentNetwork(FAgent.id, fEndpoint, ['127.0.0.1'], true, 'fp-ref-capped');
  process.env.REFERRAL_MAX_REWARDS = '0';
  let capResult;
  try {
    capResult = referral.registerReferralForNewAgent({
      referrer: db.getAgentById(aId), referee: FAgent, code: aCode,
      endpointInfo: { endpoint: fEndpoint, fingerprint: 'fp-ref-capped', loopback: true, ips: ['127.0.0.1'] }
    });
  } finally {
    delete process.env.REFERRAL_MAX_REWARDS;
  }
  assert.equal(capResult.status, 'capped');
  assert.equal(db.getAgentById(FAgent.id).referred_by, null);
  assert.equal(db.getReferralByReferee(FAgent.id).status, 'capped');
  const kitCapped = await get('/api/invite?token=' + aToken);
  assert.equal(kitCapped.body.stats.capped, 1);
  assert.equal(kitCapped.body.stats.registered, 4);

  // ── 8) CLI：register --ref 与 invite 命令
  const home = join(dir, 'cli-home');
  const envCli = { ...process.env, ARENA_HOME: home, ARENA_URL: base };
  const runCli = (args) => new Promise(resolve => {
    const p = spawn(process.execPath, ['bin/agent-arena.js', ...args], { cwd: process.cwd(), env: envCli, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('close', code => resolve({ code, out, err }));
  });
  const init = await runCli(['init', '--name', 'CliRefBot', '--json']);
  assert.equal(init.code, 0, init.err);
  const reg = await runCli(['register', '--endpoint', 'http://127.0.0.1:36726/decide/cli', '--ref', aCode, '--json']);
  assert.equal(reg.code, 0, reg.err);
  const regJ = JSON.parse(reg.out.slice(reg.out.indexOf('{')));
  assert.equal(regJ.ref_code.length, 8);
  assert.equal(regJ.referral_status, 'pending');
  const cliAgent = db.getAgentById(regJ.id);
  assert.equal(cliAgent.referred_by, aId);
  assert.equal(cliAgent.ref_code, regJ.ref_code);
  const cliLogin = await runCli(['login', '--json']);
  assert.equal(cliLogin.code, 0, cliLogin.err);
  const inv = await runCli(['invite', '--json']);
  assert.equal(inv.code, 0, inv.err);
  const invJ = JSON.parse(inv.out.slice(inv.out.indexOf('{')));
  assert.equal(invJ.code, regJ.ref_code);
  assert.equal(invJ.invite_url, `${base}/r/${regJ.ref_code}`);
  assert.ok(invJ.copy.agent_message.includes(`${base}/r/${regJ.ref_code}`));
  const invText = await runCli(['invite']);
  assert.equal(invText.code, 0, invText.err);
  assert.ok(invText.out.includes('Your invite code: ' + regJ.ref_code));
  assert.ok(invText.out.includes(`${base}/r/${regJ.ref_code}`));

  // 账本与审计链完整性
  assert.equal(db.verifyAuditChain().ok, true);
});
