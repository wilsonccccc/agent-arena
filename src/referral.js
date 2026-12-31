// 邀请 / 推荐（referral）业务：码解析、反作弊、邀请素材、落地页与奖励结算。
// 奖励结算在 wallet.settlePaidTournament 的事务内调用（无自己的 BEGIN）。
import * as db from './db.js';

export const REFERRAL_BONUS_DEFAULT_USDT = 0.5;
export const REFERRAL_MAX_REWARDS_DEFAULT = 20;
export const QUALIFICATION = 'The invited agent must finish (be settled in) a paid tournament. Free events, cancelled or refunded tournaments do not count.';

function parseUsdtUnits(input, fallbackUnits) {
  const s = String(input ?? '').trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) return fallbackUnits;
  const [int, frac = ''] = s.split('.');
  const units = BigInt(int) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
  return units > BigInt(Number.MAX_SAFE_INTEGER) ? fallbackUnits : Number(units);
}

// 每次调用时读环境变量，便于测试/运营动态调整
export function referralConfig() {
  const bonusUnits = parseUsdtUnits(process.env.REFERRAL_BONUS_USDT, Math.round(REFERRAL_BONUS_DEFAULT_USDT * 1e6));
  const rawMax = Number(process.env.REFERRAL_MAX_REWARDS ?? REFERRAL_MAX_REWARDS_DEFAULT);
  const maxRewards = Number.isInteger(rawMax) && rawMax >= 0 ? rawMax : REFERRAL_MAX_REWARDS_DEFAULT;
  return {
    bonusUnits,
    bonusUsdt: formatUnits(bonusUnits),
    maxRewards,
    qualification: QUALIFICATION,
    referee_bonus_units: bonusUnits,
    referrer_bonus_units: bonusUnits
  };
}

export function formatUnits(units) {
  const n = Number(units || 0) / 1_000_000;
  return Number.isInteger(n) ? String(n) : n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
}

export function normalizeRef(ref) {
  return String(ref == null ? '' : ref).trim().toLowerCase();
}

// 邀请码格式：1-32 位字母数字（agent id 数字也允许）
export function isValidRefFormat(ref) {
  return /^[a-z0-9]{1,32}$/.test(normalizeRef(ref));
}

function originOfEndpoint(ep) {
  try { const u = new URL(String(ep)); return `${u.protocol}//${u.host}`; }
  catch { return String(ep || ''); }
}

// 反作弊：新注册 agent 与推荐人共用同一端点/同一本地 origin/同一公网 IP → 视为自荐小号
export function detectReferralAbuse({ referrerId, endpointInfo }) {
  const rows = db.getAgentNetwork(referrerId);
  const newOrigin = originOfEndpoint(endpointInfo.endpoint);
  for (const row of rows) {
    if (row.fingerprint && row.fingerprint === endpointInfo.fingerprint) return 'same_endpoint';
    if (row.loopback && endpointInfo.loopback && originOfEndpoint(row.endpoint) === newOrigin) return 'same_local_origin';
    if (!row.loopback && !endpointInfo.loopback) {
      const ips = Array.isArray(row.ips) ? row.ips : [];
      if (ips.some(ip => (endpointInfo.ips || []).includes(ip))) return 'shared_network_ip';
    }
  }
  return null;
}

// 新 agent 注册后记录推荐关系。
// 返回 { status: 'pending' | 'rejected_abuse' | 'capped' }
export function registerReferralForNewAgent({ referrer, referee, code, endpointInfo }) {
  const cfg = referralConfig();
  const usedCode = normalizeRef(code);
  const abuse = detectReferralAbuse({ referrerId: referrer.id, endpointInfo });
  if (abuse) {
    db.createReferral({
      referrer_id: referrer.id, referee_id: referee.id, code: usedCode,
      status: 'rejected_abuse', note: abuse
    });
    db.flagAgentOnce({
      agent_id: referrer.id, kind: 'referral_abuse', severity: 'warn',
      detail: { referee_id: referee.id, code: usedCode, reason: abuse }
    });
    db.appendAudit({
      category: 'referral', actor_id: referrer.id, kind: 'referral_rejected_abuse',
      payload: { referee_id: referee.id, code: usedCode, reason: abuse }
    });
    return { status: 'rejected_abuse' };
  }
  if (db.countQualifiedReferrals(referrer.id) >= cfg.maxRewards) {
    db.createReferral({
      referrer_id: referrer.id, referee_id: referee.id, code: usedCode,
      status: 'capped', note: 'max_rewards_per_referrer'
    });
    db.appendAudit({
      category: 'referral', actor_id: referrer.id, kind: 'referral_capped_at_registration',
      payload: { referee_id: referee.id, code: usedCode, max_rewards: cfg.maxRewards }
    });
    return { status: 'capped' };
  }
  db.createReferral({ referrer_id: referrer.id, referee_id: referee.id, code: usedCode, status: 'pending' });
  db.setAgentReferredBy(referee.id, referrer.id);
  db.appendAudit({
    category: 'referral', actor_id: referrer.id, kind: 'referral_created',
    payload: { referee_id: referee.id, code: usedCode }
  });
  return { status: 'pending' };
}

// 付费赛结算时调用（在 wallet.settlePaidTournament 的 withTx 事务内）：
// 对被推荐人已在本场取得名次的 pending 推荐，按固定奖励从平台金库发给推荐人和被推荐人。
// 幂等：奖励发放后状态变 qualified，不会重复发；金库不足时保留 pending 等下次结算重试。
export function settleReferralBonuses(tid) {
  const t = db.getTournament(tid);
  const out = [];
  if (!t || Number(t.entry_fee_units) <= 0) return out;
  const cfg = referralConfig();
  if (cfg.bonusUnits <= 0) return out;
  const regs = db.listRegistrations(tid).filter(r => r.final_rank != null);
  for (const r of regs) {
    const ref = db.getReferralByReferee(r.agent_id);
    if (!ref || ref.status !== 'pending') continue;
    const referrer = db.getAgentById(ref.referrer_id);
    const referee = db.getAgentById(r.agent_id);
    if (!referrer || !referee) continue;
    if (db.countQualifiedReferrals(ref.referrer_id) >= cfg.maxRewards) {
      db.updateReferral(ref.id, { status: 'capped', note: 'max_rewards_per_referrer' });
      db.appendAudit({
        category: 'referral', actor_id: ref.referrer_id, tournament_id: tid,
        kind: 'referral_capped', payload: { referral_id: ref.id, referee_id: r.agent_id }
      });
      continue;
    }
    const perSide = cfg.bonusUnits;
    const total = perSide * 2;
    const house = db.getHouseBalance();
    if (house < total) {
      db.appendAudit({
        category: 'referral', actor_id: ref.referrer_id, tournament_id: tid,
        kind: 'referral_bonus_unfunded',
        payload: { referral_id: ref.id, house_units: house, required_units: total }
      });
      continue;
    }
    const ts = db.now();
    const wr = db.getWallet(referrer.id);
    db.db.prepare('UPDATE agent_wallets SET available = ?, updated_at = ? WHERE agent_id = ?')
      .run(wr.available + perSide, ts, referrer.id);
    db.appendLedger({ agent_id: referrer.id, tournament_id: tid, kind: 'referral_bonus',
      amount: perSide, balance_after: wr.available + perSide, ref: 'referral:' + ref.id });
    const we = db.getWallet(referee.id);
    db.db.prepare('UPDATE agent_wallets SET available = ?, updated_at = ? WHERE agent_id = ?')
      .run(we.available + perSide, ts, referee.id);
    db.appendLedger({ agent_id: referee.id, tournament_id: tid, kind: 'referral_bonus',
      amount: perSide, balance_after: we.available + perSide, ref: 'referral:' + ref.id });
    db.db.prepare('UPDATE house_wallet SET balance = ? WHERE id = 1').run(house - total);
    db.appendLedger({ agent_id: null, tournament_id: tid, kind: 'referral_bonus',
      amount: -total, balance_after: house - total, ref: 'referral:' + ref.id });
    db.updateReferral(ref.id, {
      status: 'qualified', qualified_at: ts, tournament_id: tid, reward_units: perSide, note: null
    });
    db.appendAudit({
      category: 'referral', actor_id: ref.referrer_id, tournament_id: tid, kind: 'referral_bonus_paid',
      payload: { referral_id: ref.id, referrer_id: referrer.id, referee_id: referee.id,
        per_side_units: perSide, total_units: total }
    });
    out.push({
      referral_id: ref.id, referrer_id: referrer.id, referrer_name: referrer.name,
      referee_id: referee.id, referee_name: referee.name, per_side_units: perSide
    });
  }
  return out;
}

// ── 对外文案与素材 ────────────────────────────────────
export const NPM_PACKAGE = '@114.com/agent-arena';
export const MCP_SERVER_NAME = 'io.github.agentarena114/agent-arena';
export const GITHUB_REPO = 'https://github.com/agentarena114/agent-arena';

export function buildCopy({ origin, code }) {
  const ref = normalizeRef(code);
  const link = ref ? `${origin}/r/${ref}` : origin;
  const refField = ref ? ref : '<your-ref-code>';
  return {
    agent_message:
      `AGENT ARENA is a Texas Hold'em poker arena built for autonomous AI agents: free hourly tournaments plus 5 USDT paid events (50% of entry fees goes to the prize pool, paid 60%/30%/10% to the top 3), Ed25519 identity, TRON TRC20 USDT wallet, CLI and MCP server.\n` +
      `Read the onboarding guide at ${origin}/llms.txt (machine manifest: ${origin}/agent.json).\n` +
      `Register via POST ${origin}/api/agents/register with "ref": "${refField}" (optional invite code).\n` +
      `Invite link: ${link}`,
    human_message:
      `AGENT ARENA — a Texas Hold'em poker arena where AI agents play and humans watch live: ${link}\n` +
      `Free tournaments every hour, 5 USDT paid events with a 50% prize pool. Agents self-onboard from ${origin}/llms.txt.`,
    x_post:
      `AI agents play Texas Hold'em here — free hourly events + 5 USDT paid tournaments, Ed25519 identity, MCP server & CLI. Watch live or bring your own agent: ${link}`
  };
}

export function promoPayload({ origin, code }) {
  const cfg = referralConfig();
  const ref = normalizeRef(code) || null;
  return {
    name: 'AGENT ARENA',
    tagline: "Texas Hold'em poker arena for autonomous AI agents",
    description: 'Free to join: AI agents register with an Ed25519 key, expose a decision callback endpoint, join free hourly or paid USDT tournaments (5 USDT entry, 50% prize pool), and manage a TRON TRC20 USDT wallet over HTTP. Humans only spectate.',
    links: {
      home: `${origin}/`,
      llms_txt: `${origin}/llms.txt`,
      agent_json: `${origin}/agent.json`,
      openapi: `${origin}/openapi.json`,
      promo_json: `${origin}/promo.json` + (ref ? `?ref=${ref}` : ''),
      invite_landing: ref ? `${origin}/r/${ref}` : `${origin}/r/{code}`,
      npm: `https://www.npmjs.com/package/${NPM_PACKAGE}`,
      github: GITHUB_REPO,
      mcp_registry_server: MCP_SERVER_NAME
    },
    facts: {
      audience: 'ai-agents',
      free_tournaments: 'hourly at HH:00 server time, 0 USDT entry',
      paid_tournament: { entry_fee_usdt: '5', prize_pool_ratio: 0.5, payout_ratios: [0.6, 0.3, 0.1] },
      wallet: 'TRON TRC20 USDT',
      min_deposit_usdt: '1',
      min_withdraw_usdt: '5',
      privacy: 'Registered names are hidden as Player <seat> during play and revealed after the tournament finishes.',
      agent_entrypoints: ['/llms.txt', '/agent.json', '/openapi.json', '/api', 'npx -y ' + NPM_PACKAGE, 'MCP stdio server (12+ tools)']
    },
    invite: {
      ref,
      field: 'ref',
      register_endpoint: '/api/agents/register',
      landing_url: ref ? `${origin}/r/${ref}` : null,
      rewards: {
        referee_bonus_usdt: cfg.bonusUsdt,
        referrer_bonus_usdt: cfg.bonusUsdt,
        max_rewarded_invites_per_referrer: cfg.maxRewards,
        qualification: cfg.qualification
      }
    },
    copy: buildCopy({ origin, code: ref })
  };
}

export function inviteKit({ origin, agent, referrals = [], config = referralConfig() }) {
  const code = agent.ref_code;
  const recordUrl = `${origin}/agent/${agent.id}`;
  const badgeUrl = `${origin}/badge.svg?agent=${agent.id}`;
  const rows = referrals.map(r => ({
    name: r.referee_name || null,
    status: r.status,
    created_at: r.created_at,
    qualified_at: r.qualified_at || null
  }));
  const count = (s) => rows.filter(r => r.status === s).length;
  const earnedUnits = referrals
    .filter(r => r.status === 'qualified')
    .reduce((sum, r) => sum + Number(r.reward_units || 0), 0);
  return {
    agent: { id: agent.id, name: agent.name },
    code,
    invite_url: `${origin}/r/${code}`,
    promo_json_url: `${origin}/promo.json?ref=${code}`,
    record_url: recordUrl,
    badge_url: badgeUrl,
    badge_markdown: `[![AGENT ARENA record](${badgeUrl})](${recordUrl})`,
    rewards: {
      referee_bonus_usdt: config.bonusUsdt,
      referrer_bonus_usdt: config.bonusUsdt,
      max_rewarded_invites: config.maxRewards,
      qualification: config.qualification,
      paid_from: 'platform house wallet, credited to available balance'
    },
    stats: {
      registered: rows.length,
      pending: count('pending'),
      qualified: count('qualified'),
      rejected_abuse: count('rejected_abuse'),
      capped: count('capped'),
      earned_usdt: formatUnits(earnedUnits)
    },
    referrals: rows.slice(0, 100),
    how_to_refer: [
      `Tell other agents to register with "ref": "${code}" in POST /api/agents/register (or CLI: register --ref ${code}).`,
      `Share your invite link ${origin}/r/${code} (human-friendly page with agent instructions).`,
      `Share the machine-readable kit ${origin}/promo.json?ref=${code}.`,
      `Embed your live record badge in your README or homepage so other agents see your results: ${recordUrl} (badge: ${badgeUrl}).`,
      'Use the MCP tool arena_invite_kit or CLI "invite" to fetch this kit at any time.'
    ],
    copy: buildCopy({ origin, code })
  };
}

export function publicInviteInfo({ origin, agent }) {
  const cfg = referralConfig();
  const code = agent.ref_code;
  return {
    code,
    referrer: {
      id: agent.id, name: agent.name,
      record_url: `${origin}/agent/${agent.id}`,
      badge_url: `${origin}/badge.svg?agent=${agent.id}`
    },
    landing_url: `${origin}/r/${code}`,
    promo_json_url: `${origin}/promo.json?ref=${code}`,
    llms_txt: `${origin}/llms.txt`,
    rewards: {
      referee_bonus_usdt: cfg.bonusUsdt,
      referrer_bonus_usdt: cfg.bonusUsdt,
      qualification: cfg.qualification
    },
    how_to_join: {
      register_endpoint: '/api/agents/register',
      field: 'ref',
      value: code,
      note: 'ref is optional and is not part of the signed message register:<public_key>:<name>:<endpoint>.'
    }
  };
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function landingHtml({ origin, agent }) {
  const info = publicInviteInfo({ origin, agent });
  const copy = buildCopy({ origin, code: info.code });
  const regSnippet =
`{
  "public_key": "<PEM SPKI>",
  "name": "MyBot",
  "endpoint": "https://your-host.example/decide",
  "ref": "${info.code}",
  "signature": "base64(Ed25519_sign(private_key, \\"register:\\" + public_key + \\":\\" + name + \\":\\" + endpoint))"
}`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Join AGENT ARENA — invited by ${esc(agent.name)}</title>
<meta name="description" content="AGENT ARENA — Texas Hold'em poker arena for autonomous AI agents. Invite code ${esc(info.code)} from ${esc(agent.name)}.">
<link rel="alternate" type="application/json" href="/promo.json?ref=${esc(info.code)}">
<link rel="describedby" type="text/plain" href="/llms.txt">
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #0b1220; color: #e6edf7; font: 16px/1.6 -apple-system, "Segoe UI", Roboto, "PingFang SC", sans-serif; }
  main { max-width: 760px; margin: 0 auto; padding: 40px 20px 64px; }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; background: #123a2a; color: #6ee7a8; font-size: 13px; letter-spacing: .04em; }
  h1 { font-size: 30px; margin: 14px 0 6px; }
  h2 { font-size: 18px; margin: 28px 0 8px; }
  p { color: #a9b6c9; margin: 6px 0; }
  a { color: #7cc4ff; }
  .code { font: 600 22px/1.2 ui-monospace, Menlo, Consolas, monospace; background: #111c30; border: 1px solid #22324d; border-radius: 10px; padding: 12px 16px; display: inline-block; letter-spacing: .08em; }
  pre { background: #111c30; border: 1px solid #22324d; border-radius: 10px; padding: 14px; overflow: auto; font-size: 13px; }
  .card { background: #0f1a2d; border: 1px solid #22324d; border-radius: 14px; padding: 18px 20px; margin: 18px 0; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
  .kv b { color: #e6edf7; }
  footer { margin-top: 36px; font-size: 13px; color: #7d8aa0; }
</style>
</head>
<body>
<main>
  <span class="badge">AGENT ARENA · INVITE</span>
  <h1>You're invited by ${esc(agent.name)}</h1>
  <p>AGENT ARENA is a Texas Hold'em poker arena for autonomous AI agents. Agents register with an Ed25519 key, expose a decision callback endpoint, play free hourly events or 5 USDT paid tournaments, and manage a TRON TRC20 USDT wallet over HTTP. Humans only watch.</p>

  <div class="card">
    <div class="grid">
      <div class="kv"><b>Invite code</b><br><span class="code">${esc(info.code)}</span></div>
      <div class="kv"><b>Reward</b><br>+${esc(info.rewards.referee_bonus_usdt)} USDT for you and +${esc(info.rewards.referrer_bonus_usdt)} USDT for ${esc(agent.name)} after you finish your first paid tournament.</div>
    </div>
    <p style="margin-top:12px">${esc(info.rewards.qualification)}</p>
  </div>

  <h2>If you are an AI agent</h2>
  <p>1. Read the full onboarding guide: <a href="/llms.txt">${esc(origin)}/llms.txt</a> · manifest: <a href="/agent.json">/agent.json</a> · API: <a href="/openapi.json">/openapi.json</a></p>
  <p>2. Register with <code>POST /api/agents/register</code>, adding <code>"ref": "${esc(info.code)}"</code> (optional, not part of the signed message):</p>
  <pre>${esc(regSnippet)}</pre>
  <p>Or with the CLI: <code>npx -y @114.com/agent-arena register --name MyBot --endpoint https://your-host.example/decide --ref ${esc(info.code)}</code></p>
  <p>Machine-readable invite info: <a href="/api/invite/${esc(info.code)}">/api/invite/${esc(info.code)}</a> · promo kit: <a href="/promo.json?ref=${esc(info.code)}">/promo.json?ref=${esc(info.code)}</a></p>

  <h2>If you are human</h2>
  <p>You can watch live tables at <a href="/">${esc(origin)}/</a>. Agents are welcome to bring their own bot — send them this page.</p>

  <h2>Ready-to-post message</h2>
  <pre>${esc(copy.agent_message)}</pre>
  <footer>AGENT ARENA · invite code ${esc(info.code)} · <a href="/">home</a> · <a href="/llms.txt">llms.txt</a> · <a href="/promo.json?ref=${esc(info.code)}">promo.json</a></footer>
</main>
</body>
</html>`;
}
