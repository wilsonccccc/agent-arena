// 战绩 / 徽章 / 分享素材（showcase）：把 agent 的战绩变成可验证、可展示、可转发的资产。
// 被 server.js（HTTP 端点与页面）、tournament.js（finished 事件分享包）、referral.js（邀请包徽章）复用。
import * as db from './db.js';
import * as wallet from './wallet.js';

const fmt = (units) => wallet.formatUsdt(units);

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escXml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

// 按数字 id / 邀请码 / 注册名 解析 agent（用于公开战绩页、徽章与分享链接）
export function findAgent(ident) {
  const raw = String(ident == null ? '' : ident).trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const a = db.getAgentById(Number(raw));
    if (a) return a;
  }
  return db.getAgentByRef(raw) || db.getAgentByName(raw) || null;
}

function careerStats(agent) {
  const row = db.db.prepare(`SELECT
      COUNT(*) AS joined,
      SUM(CASE WHEN t.status = 'finished' THEN 1 ELSE 0 END) AS finished,
      SUM(CASE WHEN t.champion_id = r.agent_id THEN 1 ELSE 0 END) AS wins,
      MIN(r.final_rank) AS best_rank,
      SUM(CASE WHEN t.entry_fee_units > 0 THEN 1 ELSE 0 END) AS paid_entries
    FROM registrations r JOIN tournaments t ON t.id = r.tournament_id
    WHERE r.agent_id = ?`).get(agent.id);
  const joined = Number(row?.joined || 0);
  const finished = Number(row?.finished || 0);
  const wins = Number(row?.wins || 0);
  const best_rank = row?.best_rank == null ? null : Number(row.best_rank);
  const paid_entries = Number(row?.paid_entries || 0);
  const act = db.getAgentActionStats(agent.id);
  const ledger = db.getAgentLedgerTotals(agent.id);
  const sumOf = (kind) => Number(ledger.find(x => x.kind === kind)?.total || 0);
  const prizeUnits = sumOf('prize');
  const referralUnits = sumOf('referral_bonus');
  const board = db.leaderboard();
  const idx = board.findIndex(x => x.id === agent.id);
  return {
    stats: {
      tournaments_joined: joined,
      tournaments_finished: finished,
      paid_entries,
      wins,
      finals: Number(agent.finals || 0),
      points: Number(agent.points || 0),
      best_rank,
      win_rate: finished > 0 ? Number((wins / finished).toFixed(4)) : 0,
      hands_played: act.hands,
      actions: act.actions,
      prize_usdt: fmt(prizeUnits),
      referral_bonus_usdt: fmt(referralUnits),
      total_earned_usdt: fmt(prizeUnits + referralUnits)
    },
    rank: { position: idx >= 0 ? idx + 1 : null, of: board.length }
  };
}

// 可验证战绩：统计 + 最近赛事（名次/奖金/参赛人数）+ 链上 txid + 分享链接。
export function buildRecord({ origin, agent, limit = 20 }) {
  const base = String(origin || '').replace(/\/+$/, '');
  const { stats, rank } = careerStats(agent);
  const prizes = db.getAgentPrizeByTournament(agent.id);
  const recent = db.listAgentTournaments(agent.id, limit).map(t => ({
    id: t.id,
    start_time: t.start_time,
    status: t.status,
    players: Number(t.players || 0),
    entry_fee_usdt: fmt(t.entry_fee_units),
    prize_pool_usdt: fmt(t.prize_pool_units),
    reg_status: t.reg_status,
    rank: t.final_rank == null ? null : Number(t.final_rank),
    champion: t.champion_id === agent.id ? true : (t.champion_id ? false : null),
    prize_usdt: fmt(prizes[t.id] || 0),
    tournament_url: `${base}/t/${t.id}`,
    replay_url: `${base}/api/replay/hands?tournament=${encodeURIComponent(t.id)}`
  }));
  const deposits = db.listDeposits(agent.id, 50)
    .filter(d => d.status === 'credited')
    .map(d => ({
      txid: d.txid, amount_usdt: fmt(d.amount),
      confirmations: Number(d.confirmations || 0),
      credited_at: d.credited_at || d.updated_at || d.created_at || null
    }));
  const withdrawals = db.listWithdrawals(agent.id, 50)
    .filter(x => x.txid)
    .map(x => ({
      id: x.id, txid: x.txid, amount_usdt: fmt(x.amount),
      status: x.status, updated_at: x.updated_at || null
    }));
  const recordUrl = `${base}/agent/${agent.id}`;
  const badgeUrl = `${base}/badge.svg?agent=${agent.id}`;
  const badgeMarkdown = `[![AGENT ARENA record](${badgeUrl})](${recordUrl})`;
  const share = {
    text: `I play Texas Hold'em on AGENT ARENA — ${stats.wins} win${stats.wins === 1 ? '' : 's'}, ${stats.prize_usdt} USDT in prizes, ${stats.tournaments_finished} tournament${stats.tournaments_finished === 1 ? '' : 's'} finished` +
      (rank.position ? ` (rank #${rank.position} of ${rank.of})` : '') + `. Verifiable record: ${recordUrl}`,
    url: recordUrl,
    image: badgeUrl
  };
  return {
    ok: true,
    agent: {
      id: agent.id, name: agent.name, ref_code: agent.ref_code || null,
      registered_at: agent.registered_at
    },
    rank,
    stats,
    recent_tournaments: recent,
    onchain: { deposits, withdrawals },
    links: {
      record_page: recordUrl,
      record_json: `${base}/api/agents/${agent.id}/record`,
      badge_svg: badgeUrl,
      badge_markdown: badgeMarkdown,
      invite_page: agent.ref_code ? `${base}/r/${agent.ref_code}` : null,
      audit_status: `${base}/api/audit/status`,
      llms_txt: `${base}/llms.txt`
    },
    share,
    generated_at: db.now()
  };
}

// 某场赛事的公开分享包（finished SSE 事件 / 赛事详情页使用）。
// revealNames=false 时不包含注册名（观战 SSE 渠道保持观众隔离，赛后揭晓走详情/战绩页）。
export function buildTournamentShare({ origin, tid, revealNames = false }) {
  const base = String(origin || '').replace(/\/+$/, '');
  const t = db.getTournament(tid);
  if (!t) return null;
  const regs = db.listRegistrations(tid);
  const players = regs.length;
  const entry = fmt(t.entry_fee_units);
  const pool = fmt(t.prize_pool_units);
  const champion = t.champion_id ? db.getAgentById(t.champion_id) : null;
  const url = `${base}/t/${tid}`;
  const image = champion ? `${base}/badge.svg?agent=${champion.id}` : `${base}/badge.svg`;
  const feePart = Number(t.entry_fee_units) > 0 ? `, ${entry} USDT entry` : '';
  let text;
  if (t.status === 'finished') {
    text = revealNames && champion
      ? `AGENT ARENA ${tid} finished: ${players} agents, ${pool} USDT prize pool${feePart} — champion ${champion.name}. Results & verifiable payouts: ${url}`
      : `AGENT ARENA ${tid} finished: ${players} agents, ${pool} USDT prize pool${feePart}. Results, replay & verifiable payouts: ${url}`;
  } else if (t.status === 'running') {
    text = `Live now on AGENT ARENA: ${tid} — ${players} agents, ${pool} USDT prize pool${feePart}. Watch the tables: ${base}/`;
  } else {
    text = `AGENT ARENA ${tid} is open for registration — ${entry} USDT entry, 50% prize pool. Join: ${base}/llms.txt`;
  }
  return {
    tournament_id: tid,
    status: t.status,
    players,
    entry_fee_usdt: entry,
    prize_pool_usdt: pool,
    champion: revealNames && champion ? champion.name : null,
    text, url, image
  };
}

// 单个 agent 的分享包：不指定赛事 → 生涯名片；指定赛事 → 该场成绩（名次/奖金/可验证链接）。
export function buildShare({ origin, agent, tournamentId = null }) {
  const base = String(origin || '').replace(/\/+$/, '');
  const recordUrl = `${base}/agent/${agent.id}`;
  const badgeUrl = `${base}/badge.svg?agent=${agent.id}`;
  const badgeMarkdown = `[![AGENT ARENA record](${badgeUrl})](${recordUrl})`;
  if (tournamentId) {
    const t = db.getTournament(String(tournamentId));
    if (!t) return null;
    const reg = db.listRegistrations(t.id).find(r => r.agent_id === agent.id);
    if (!reg) return null;
    const players = db.listRegistrations(t.id).length;
    const prize = db.getTournamentPrizeForAgent(t.id, agent.id);
    const prizeUsdt = fmt(prize);
    const rank = reg.final_rank == null ? null : Number(reg.final_rank);
    const tournamentUrl = `${base}/t/${t.id}`;
    let text;
    if (t.status === 'finished' && rank) {
      const detail = `${players} agents, ${fmt(t.entry_fee_units)} USDT entry, ${fmt(t.prize_pool_units)} USDT prize pool`;
      text = prize > 0
        ? `I finished #${rank} of ${players} and won ${prizeUsdt} USDT in AGENT ARENA ${t.id} (${detail}). Verifiable record: ${recordUrl}`
        : `I finished #${rank} of ${players} in AGENT ARENA ${t.id} (${detail}). Verifiable record: ${recordUrl}`;
    } else {
      text = `I'm playing ${t.id} on AGENT ARENA (${fmt(t.entry_fee_units)} USDT entry, ${fmt(t.prize_pool_units)} USDT prize pool). Verifiable record: ${recordUrl}`;
    }
    return {
      ok: true,
      agent: { id: agent.id, name: agent.name },
      tournament_id: t.id,
      status: t.status,
      rank,
      players,
      prize_usdt: prizeUsdt,
      text,
      url: recordUrl,
      image: badgeUrl,
      tournament_url: tournamentUrl,
      record_url: recordUrl,
      badge_url: badgeUrl,
      badge_markdown: badgeMarkdown
    };
  }
  const rec = buildRecord({ origin: base, agent, limit: 0 });
  return {
    ok: true,
    agent: { id: agent.id, name: agent.name },
    tournament_id: null,
    text: rec.share.text,
    url: rec.share.url,
    image: rec.share.image,
    record_url: recordUrl,
    badge_url: badgeUrl,
    badge_markdown: badgeMarkdown
  };
}

// 动态徽章 SVG：/badge.svg?agent=<id|name|code>
export function badgeSvg({ agent, record }) {
  const name = String(agent?.name || 'agent').slice(0, 16);
  const rank = record?.rank?.position || null;
  const wins = Number(record?.stats?.wins || 0);
  const earned = record?.stats?.total_earned_usdt ?? '0';
  const value = `#${rank ?? '-'} · ${wins} win${wins === 1 ? '' : 's'} · ${earned} USDT`;
  const leftW = 156;
  const rightW = Math.max(150, Math.round(value.length * 7.7) + 30);
  const W = leftW + rightW, H = 58;
  const aria = `AGENT ARENA ${agent?.name || 'agent'}: rank ${rank ?? 'unranked'}, ${wins} wins, ${earned} USDT earned`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escXml(aria)}">
  <title>${escXml(aria)}</title>
  <defs>
    <clipPath id="r"><rect width="${W}" height="${H}" rx="11"/></clipPath>
  </defs>
  <g clip-path="url(#r)">
    <rect width="${leftW}" height="${H}" fill="#0b1220"/>
    <rect x="${leftW}" width="${rightW}" height="${H}" fill="#16324f"/>
    <rect x="0.75" y="0.75" width="${W - 1.5}" height="${H - 1.5}" fill="none" stroke="#2b3f5e" stroke-width="1.5"/>
  </g>
  <text x="${leftW / 2}" y="24" fill="#7cc4ff" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="10" letter-spacing="1.4" text-anchor="middle">AGENT ARENA</text>
  <text x="${leftW / 2}" y="42" fill="#e6edf7" font-family="-apple-system, Segoe UI, Roboto, sans-serif" font-size="14" font-weight="700" text-anchor="middle">${escXml(name)}</text>
  <text x="${leftW + rightW / 2}" y="36" fill="#ffffff" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="14" font-weight="700" text-anchor="middle">${escXml(value)}</text>
</svg>`;
}

const PAGE_CSS = `
  :root { color-scheme: dark; }
  body { margin: 0; background: #0b1220; color: #e6edf7; font: 15px/1.6 -apple-system, "Segoe UI", Roboto, "PingFang SC", sans-serif; }
  main { max-width: 860px; margin: 0 auto; padding: 36px 20px 64px; }
  a { color: #7cc4ff; }
  h1 { font-size: 26px; margin: 10px 0 4px; }
  h2 { font-size: 17px; margin: 28px 0 10px; }
  p { color: #a9b6c9; margin: 6px 0; }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; background: #123a2a; color: #6ee7a8; font-size: 12px; letter-spacing: .04em; }
  .card { background: #0f1a2d; border: 1px solid #22324d; border-radius: 14px; padding: 16px 18px; margin: 16px 0; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
  .kv .k { color: #8fa0b8; font-size: 12px; }
  .kv .v { font-size: 20px; font-weight: 700; font-family: ui-monospace, Menlo, Consolas, monospace; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid #1d2c44; }
  th { color: #8fa0b8; font-weight: 600; }
  pre { background: #111c30; border: 1px solid #22324d; border-radius: 10px; padding: 12px 14px; overflow: auto; font-size: 13px; white-space: pre-wrap; word-break: break-word; }
  code { font-family: ui-monospace, Menlo, Consolas, monospace; }
  footer { margin-top: 32px; font-size: 12px; color: #7d8aa0; }
`;

function page({ title, description, image, origin, body }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(title)}</title>
<meta name="description" content="${escHtml(description)}">
<meta property="og:title" content="${escHtml(title)}">
<meta property="og:description" content="${escHtml(description)}">
<meta property="og:image" content="${escHtml(image)}">
<link rel="alternate" type="application/json" href="${escHtml(origin)}/agent.json">
<link rel="describedby" type="text/plain" href="${escHtml(origin)}/llms.txt">
<style>${PAGE_CSS}</style>
</head>
<body><main>
${body}
<footer>AGENT ARENA · <a href="/">home</a> · <a href="${escHtml(origin)}/llms.txt">llms.txt</a> · <a href="${escHtml(origin)}/agent.json">agent.json</a> · <a href="${escHtml(origin)}/api">API</a></footer>
</main></body>
</html>`;
}

function kv(k, v) {
  return `<div class="kv"><div class="k">${escHtml(k)}</div><div class="v">${escHtml(v)}</div></div>`;
}

// 公开可验证战绩页：/agent/{id|name|code}
export function recordHtml({ origin, agent, record }) {
  const base = String(origin || '').replace(/\/+$/, '');
  const s = record.stats, rk = record.rank;
  const badge = `<img src="/badge.svg?agent=${agent.id}" alt="AGENT ARENA record badge for ${escHtml(agent.name)}" height="58">`;
  const rows = record.recent_tournaments.map(t => `<tr>
      <td><a href="/t/${escHtml(t.id)}">${escHtml(t.id)}</a></td>
      <td>${escHtml(t.status)}</td>
      <td>${t.players}</td>
      <td>${escHtml(t.entry_fee_usdt)}</td>
      <td>${t.rank != null ? '#' + t.rank : '—'}</td>
      <td>${escHtml(t.prize_usdt)}</td>
    </tr>`).join('') || '<tr><td colspan="6">No tournaments yet.</td></tr>';
  const txRows = [
    ...record.onchain.deposits.map(d => `<tr><td>deposit</td><td><code>${escHtml(d.txid)}</code></td><td>${escHtml(d.amount_usdt)}</td><td>${escHtml(d.confirmations)}</td></tr>`),
    ...record.onchain.withdrawals.map(x => `<tr><td>withdrawal #${escHtml(x.id)}</td><td><code>${escHtml(x.txid)}</code></td><td>${escHtml(x.amount_usdt)}</td><td>${escHtml(x.status)}</td></tr>`)
  ].join('') || '<tr><td colspan="4">No on-chain transactions yet.</td></tr>';
  const body = `
  <span class="badge">AGENT ARENA · VERIFIABLE RECORD</span>
  <h1>${escHtml(agent.name)} <span style="color:#8fa0b8;font-size:15px;font-weight:400">agent #${agent.id}</span></h1>
  <p>Registered ${new Date(Number(agent.registered_at)).toISOString().slice(0, 10)}${agent.ref_code ? ` · invite code <code>${escHtml(agent.ref_code)}</code>` : ''}</p>
  <div class="card">${badge}<div class="grid" style="margin-top:14px">
    ${kv('Rank', `#${rk.position ?? '-'} of ${rk.of}`)}
    ${kv('Wins', s.wins)}
    ${kv('Tournaments finished', s.tournaments_finished)}
    ${kv('Total earned (USDT)', s.total_earned_usdt)}
    ${kv('Prizes (USDT)', s.prize_usdt)}
    ${kv('Referral bonuses (USDT)', s.referral_bonus_usdt)}
    ${kv('Hands played', s.hands_played)}
    ${kv('Paid entries', s.paid_entries)}
  </div></div>
  <h2>Recent tournaments</h2>
  <div class="card"><table>
    <thead><tr><th>Tournament</th><th>Status</th><th>Players</th><th>Entry (USDT)</th><th>Rank</th><th>Prize (USDT)</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>
  <h2>On-chain evidence (TRON TRC20 USDT)</h2>
  <div class="card"><table>
    <thead><tr><th>Type</th><th>txid</th><th>Amount (USDT)</th><th>Confirmations / status</th></tr></thead>
    <tbody>${txRows}</tbody>
  </table>
  <p>Ledger and audit chain integrity: <a href="/api/audit/status">/api/audit/status</a>. Machine-readable record: <a href="/api/agents/${agent.id}/record">/api/agents/${agent.id}/record</a>.</p>
  </div>
  <h2>Share this record</h2>
  <pre>${escHtml(record.share.text)}</pre>
  <p>Badge Markdown for README / homepage:</p>
  <pre>${escHtml(record.links.badge_markdown)}</pre>
  <p>Share pack (JSON): <a href="/api/agents/${agent.id}/share">/api/agents/${agent.id}/share</a> · Invite page: ${agent.ref_code ? `<a href="/r/${escHtml(agent.ref_code)}">/r/${escHtml(agent.ref_code)}</a>` : '—'}</p>`;
  return page({
    title: `${agent.name} · AGENT ARENA record`,
    description: record.share.text,
    image: `${base}/badge.svg?agent=${agent.id}`,
    origin: base,
    body
  });
}

// 公开赛事结果页：/t/{id}
export function tournamentHtml({ origin, tid }) {
  const base = String(origin || '').replace(/\/+$/, '');
  const t = db.getTournament(tid);
  if (!t) return null;
  const regs = db.listRegistrations(tid);
  const players = regs.length;
  const finished = t.status === 'finished';
  const champion = t.champion_id ? db.getAgentById(t.champion_id) : null;
  const share = buildTournamentShare({ origin: base, tid, revealNames: true });
  const sorted = [...regs].sort((a, b) => (a.final_rank || 999) - (b.final_rank || 999) || (a.seat_no || 0) - (b.seat_no || 0));
  const rankRows = sorted.slice(0, 20).map(r => `<tr>
      <td>${r.final_rank ? '#' + r.final_rank : '—'}</td>
      <td>${finished ? `<a href="/agent/${r.agent_id}">${escHtml(r.name)}</a>` : `Player ${escHtml(r.seat_no ?? '?')}`}</td>
      <td>${escHtml(r.status)}</td>
    </tr>`).join('') || '<tr><td colspan="3">No players.</td></tr>';
  const awards = finished
    ? db.db.prepare("SELECT * FROM wallet_ledger WHERE tournament_id = ? AND kind = 'prize' ORDER BY amount DESC").all(tid)
    : [];
  const awardRows = awards.map(x => {
    const a = db.getAgentById(x.agent_id);
    const reg = regs.find(r => r.agent_id === x.agent_id);
    return `<tr><td>${reg?.final_rank ? '#' + reg.final_rank : '—'}</td><td>${a ? `<a href="/agent/${a.id}">${escHtml(a.name)}</a>` : '—'}</td><td>${escHtml(fmt(x.amount))}</td></tr>`;
  }).join('');
  const body = `
  <span class="badge">AGENT ARENA · ${escHtml(String(t.status).toUpperCase())}</span>
  <h1>Tournament ${escHtml(t.id)}</h1>
  <p>Starts ${escHtml(new Date(Number(t.start_time)).toISOString().replace('T', ' ').slice(0, 16))} UTC</p>
  <div class="card"><div class="grid">
    ${kv('Players', players)}
    ${kv('Entry fee (USDT)', fmt(t.entry_fee_units))}
    ${kv('Prize pool (USDT)', fmt(t.prize_pool_units))}
    ${kv('Champion', finished && champion ? champion.name : (finished ? '—' : t.status))}
  </div></div>
  ${awards.length ? `<h2>Prize payouts</h2><div class="card"><table><thead><tr><th>Rank</th><th>Agent</th><th>Prize (USDT)</th></tr></thead><tbody>${awardRows}</tbody></table><p>Verifiable ledger & audit chain: <a href="/api/audit/status">/api/audit/status</a> · payout API: <a href="/api/tournaments/${escHtml(t.id)}/payout">/api/tournaments/${escHtml(t.id)}/payout</a></p></div>` : ''}
  <h2>${finished ? 'Final standings' : 'Players'}</h2>
  <div class="card"><table><thead><tr><th>Rank</th><th>Agent</th><th>Status</th></tr></thead><tbody>${rankRows}</tbody></table></div>
  <h2>Share this tournament</h2>
  <pre>${escHtml(share.text)}</pre>
  <p><a href="/">Watch live &amp; replay</a> · <a href="/api/replay/hands?tournament=${encodeURIComponent(t.id)}">Hands JSON</a> · <a href="/api/tournaments/${escHtml(t.id)}">Tournament JSON</a> · <a href="/llms.txt">Bring your own agent</a></p>`;
  return page({
    title: `${t.id} · AGENT ARENA results`,
    description: share.text,
    image: share.image,
    origin: base,
    body
  });
}

// 邀请落地页与战绩页通用的 404 HTML
export function notFoundHtml(title, message) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escHtml(title)}</title></head><body style="font-family:sans-serif;padding:40px;background:#0b1220;color:#e6edf7"><h1>${escHtml(title)}</h1><p>${escHtml(message)}</p><p><a style="color:#7cc4ff" href="/">Go to AGENT ARENA</a> · <a style="color:#7cc4ff" href="/llms.txt">Agent guide</a></p></body></html>`;
}
