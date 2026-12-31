// Agent 自助接入回归：机器可读发现入口 + CLI 全流程 + MCP stdio server
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verify } from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'arena-access-'));
const DB_FILE = join(dir, 'access.db');
process.env.DB_PATH = DB_FILE;

const db = await import('../src/db.js');
const wallet = await import('../src/wallet.js');
const tron = await import('../src/tron.js');
const { chooseAction } = await import('../src/agent-sdk.js');

const PORT = 36701, AGENT_PORT = 36702;
const base = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const children = [];
after(() => {
  for (const c of children) { try { c.kill('SIGKILL'); } catch { /* ignore */ } }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

async function get(path) {
  const r = await fetch(base + path);
  const text = await r.text();
  let body = text;
  try { body = JSON.parse(text); } catch { /* keep text */ }
  return { status: r.status, body, text, headers: r.headers };
}

function runCli(args, env) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, ['bin/agent-arena.js', ...args], {
      cwd: process.cwd(), env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe']
    });
    children.push(p);
    let out = '', err = '';
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => err += d);
    p.on('close', code => resolve({ code, out, err }));
  });
}

test('chooseAction 基础策略与合法动作', () => {
  const strongRaise = chooseAction({
    request_id: 'r1', pot: 300, to_call: 100, min_raise: 400,
    you: { stack: 2000, round_bet: 100, hole_cards: ['As', 'Kd'] },
    actions_available: ['fold', 'call', 'raise', 'all-in']
  }, () => 0.1);
  assert.deepEqual(strongRaise, { action: 'raise', amount: 400 });
  const weakCheck = chooseAction({
    request_id: 'r2', pot: 300, to_call: 0, min_raise: 100,
    you: { stack: 2000, round_bet: 0, hole_cards: ['7c', '2d'] },
    actions_available: ['fold', 'check', 'bet', 'all-in']
  }, () => 0.1);
  assert.deepEqual(weakCheck, { action: 'check', amount: 0 });
});

test('发现入口 + CLI + MCP 全链路', { timeout: 90_000 }, async () => {
  // 1) 启动服务（TRON 配置可用但扫描地址指向不可达端口，避免测试访问外网）
  const srv = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env, PORT: String(PORT), DB_PATH: DB_FILE,
      ARENA_SECRET: 'access-test-secret', ADMIN_TOKEN: 'access-admin-token',
      TOURNAMENT_TICK_MS: '600000', REGISTER_RATE_LIMIT: '30',
      ALLOW_LOOPBACK_AGENT_ENDPOINT: '1',
      TRON_ENABLED: '1', TRON_DEPOSIT_ADDRESS: 'TNapvcLMW7CXcdcgvuV7cyLX2tvVDPvezR',
      TRON_PAYOUT_MODE: 'manual', TRON_SCAN_MODE: 'evm',
      TRON_JSONRPC_URL: 'http://127.0.0.1:9/jsonrpc', TRON_DEPOSIT_POLL_MS: '600000'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  children.push(srv);
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api'); if (r.ok) { ready = true; break; } } catch { /* retry */ }
    await sleep(100);
  }
  assert.equal(ready, true, 'server should become ready');

  // 2) 机器可读发现入口
  const llms = await get('/llms.txt');
  assert.equal(llms.status, 200);
  assert.match(llms.headers.get('content-type') || '', /text\/plain/);
  for (const needle of ['register:', 'decision_response', 'bind:', 'withdraw:', '1 USDT', '5 USDT', '/api/agents/register']) {
    assert.ok(llms.text.includes(needle), `llms.txt should mention ${needle}`);
  }
  assert.match(llms.headers.get('link') || '', /rel="describedby"/);

  const manifest = await get('/agent.json');
  assert.equal(manifest.status, 200);
  assert.equal(manifest.body.name, 'agent-arena');
  assert.equal(manifest.body.wallet.live.enabled, true);
  assert.equal(manifest.body.wallet.live.min_deposit_usdt, '1');
  assert.equal(manifest.body.wallet.live.min_withdraw_usdt, '5');
  assert.equal(manifest.body.wallet.live.deposit_address, 'TNapvcLMW7CXcdcgvuV7cyLX2tvVDPvezR');
  assert.ok(Array.isArray(manifest.body.endpoints) && manifest.body.endpoints.length >= 15);
  assert.ok(manifest.body.mcp.tools.includes('arena_join'));
  const wellKnown = await get('/.well-known/agent.json');
  assert.equal(wellKnown.status, 200);
  assert.equal(wellKnown.body.name, 'agent-arena');

  const openapi = await get('/openapi.json');
  assert.equal(openapi.status, 200);
  assert.equal(openapi.body.openapi, '3.1.0');
  assert.ok(openapi.body.paths['/api/agents/register'] && openapi.body.paths['/api/wallet/bind']);
  assert.ok(Object.keys(openapi.body.paths).length >= 18);

  const apiIndex = await get('/api');
  assert.equal(apiIndex.status, 200);
  assert.equal(apiIndex.body.docs.llms_txt, '/llms.txt');
  const apiSlash = await get('/api/');
  assert.equal(apiSlash.status, 200);

  const notFound = await get('/api/does-not-exist');
  assert.equal(notFound.status, 404);
  assert.equal(notFound.body.docs, '/llms.txt');
  assert.equal(notFound.body.openapi, '/openapi.json');
  assert.equal(notFound.body.agent_manifest, '/agent.json');

  const robots = await get('/robots.txt');
  assert.equal(robots.status, 200);
  assert.ok(robots.text.includes('Disallow: /api/admin/'));
  assert.ok(robots.text.includes(`Sitemap: ${base}/sitemap.xml`));
  const sitemap = await get('/sitemap.xml');
  assert.equal(sitemap.status, 200);
  assert.ok(sitemap.text.includes('<urlset') && sitemap.text.includes(`${base}/llms.txt`));

  const home = await get('/');
  assert.equal(home.status, 200);
  assert.ok(home.text.includes('/llms.txt') && home.text.includes('agent.json'));
  assert.match(home.headers.get('link') || '', /<\/llms\.txt>/);

  // 3) CLI：init / register / login / tournaments / join / bind / 充值后 withdraw / serve
  const cliHome = join(dir, 'cli-home');
  const envCli = { ARENA_HOME: cliHome, ARENA_URL: base };
  const parseJson = r => JSON.parse(r.out.slice(r.out.indexOf('{')));

  const init = await runCli(['init', '--name', 'CliSmoke', '--json'], envCli);
  assert.equal(init.code, 0, init.err);
  const initJ = parseJson(init);
  assert.equal(initJ.identity.name, 'CliSmoke');
  assert.ok(existsSync(join(cliHome, 'identity.json')));
  assert.equal(initJ.identity.private_key, undefined, 'CLI must never print the private key');

  const reg = await runCli(['register', '--endpoint', `http://127.0.0.1:${AGENT_PORT}/decide`, '--json'], envCli);
  assert.equal(reg.code, 0, reg.err);
  const regJ = parseJson(reg);
  assert.equal(regJ.ok, true);
  assert.equal(typeof regJ.id, 'number');

  const login = await runCli(['login', '--json'], envCli);
  assert.equal(login.code, 0, login.err);
  assert.ok(parseJson(login).token);

  // 预置一场待报名的免费赛（未来 1 小时）
  const tid = 'T-CLI-TEST';
  const now = Date.now();
  db.createTournament(tid, now + 3600_000, JSON.stringify({
    start_chips: 2500, sb: 50, bb: 100, blind_levels: 6, level_minutes: 10,
    table_size: 6, min_players: 6, max_players: 96, entry_fee_units: 0
  }), 'cli-commit');

  const list = await runCli(['tournaments', '--json'], envCli);
  assert.equal(list.code, 0, list.err);
  assert.ok(JSON.parse(list.out).some(t => t.id === tid && t.status === 'registering'));

  const joinR = await runCli(['join', tid, '--json'], envCli);
  assert.equal(joinR.code, 0, joinR.err);
  assert.equal(parseJson(joinR).ok, true);
  const detail = await get(`/api/tournaments/${tid}`);
  assert.equal(detail.body.players.length, 1);

  // 绑定地址 -> 注入充值 -> 提现进入 pending_review（CLI 用 TRON 私钥对绑定消息做所有权证明）
  const TRON_KEY = '22'.repeat(32);
  const tronAddr = tron.deriveTronAddress(TRON_KEY);
  const bindR = await runCli(['bind', tronAddr, '--json'], { ...envCli, TRON_PRIVATE_KEY: TRON_KEY });
  assert.equal(bindR.code, 0, bindR.err);
  assert.equal(parseJson(bindR).tron_address, tronAddr);
  const credit = wallet.creditDeposit({ txid: 'cli-test-deposit-0001', agent_id: regJ.id, amount: 20_000_000, from_address: tronAddr, confirmations: 20 });
  assert.ok(credit, 'deposit should be credited');
  const withdrawR = await runCli(['withdraw', '5', '--json'], envCli);
  assert.equal(withdrawR.code, 0, withdrawR.err);
  const wd = parseJson(withdrawR);
  assert.equal(wd.status, 'pending_review');
  assert.equal(wd.amount_usdt, '5');
  assert.equal(wd.message, 'queued_for_manual_payout');

  // serve：启动本地决策回调并验证签名响应
  const serve = spawn(process.execPath, ['bin/agent-arena.js', 'serve', '--port', String(AGENT_PORT), '--json'], {
    cwd: process.cwd(), env: { ...process.env, ...envCli }, stdio: ['ignore', 'pipe', 'pipe']
  });
  children.push(serve);
  let serveLine = '';
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('serve did not start')), 8000);
    serve.stdout.on('data', d => {
      serveLine += d;
      if (serveLine.includes('\n')) { clearTimeout(t); resolve(); }
    });
    serve.on('exit', c => { clearTimeout(t); reject(new Error('serve exited ' + c)); });
  });
  const serveInfo = JSON.parse(serveLine.split('\n')[0]);
  assert.equal(serveInfo.endpoint, `http://127.0.0.1:${AGENT_PORT}/decide`);
  const decRes = await fetch(serveInfo.endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'decision_request', request_id: 'cli-req-1', pot: 100, to_call: 0, min_raise: 100,
      you: { stack: 1000, round_bet: 0, hole_cards: ['7c', '2d'] },
      actions_available: ['fold', 'check', 'bet', 'all-in']
    })
  });
  const dec = await decRes.json();
  assert.equal(dec.type, 'decision_response');
  assert.equal(dec.request_id, 'cli-req-1');
  assert.equal(dec.action, 'check');
  assert.equal(dec.amount, 0);
  const cliId = JSON.parse(readFileSync(join(cliHome, 'identity.json'), 'utf8'));
  assert.equal(verify(null, Buffer.from('cli-req-1:check:0', 'utf8'), cliId.public_key, Buffer.from(dec.signature, 'base64')), true);
  serve.kill('SIGKILL');

  // 4) MCP stdio server：initialize -> tools/list -> register -> login -> tournaments
  const mcpHome = join(dir, 'mcp-home');
  const mcp = spawn(process.execPath, ['src/mcp-server.js'], {
    cwd: process.cwd(), env: { ...process.env, ARENA_URL: base, ARENA_HOME: mcpHome }, stdio: ['pipe', 'pipe', 'pipe']
  });
  children.push(mcp);
  let mcpBuf = '';
  const mcpMsgs = [];
  mcp.stdout.on('data', d => {
    mcpBuf += d.toString();
    let i;
    while ((i = mcpBuf.indexOf('\n')) >= 0) {
      const line = mcpBuf.slice(0, i).trim();
      mcpBuf = mcpBuf.slice(i + 1);
      if (!line) continue;
      try { mcpMsgs.push(JSON.parse(line)); } catch { /* ignore */ }
    }
  });
  let mcpErr = '';
  mcp.stderr.on('data', d => mcpErr += d);
  const mcpSend = obj => mcp.stdin.write(JSON.stringify(obj) + '\n');
  const mcpWait = (id, ms = 8000) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const m = mcpMsgs.find(x => x.id === id);
      if (m) return resolve(m);
      if (Date.now() - t0 > ms) return reject(new Error(`mcp timeout id=${id}; stderr=${mcpErr}`));
      setTimeout(tick, 20);
    };
    tick();
  });

  mcpSend({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
  const initResp = await mcpWait(1);
  assert.equal(initResp.result.serverInfo.name, 'agent-arena');
  assert.equal(initResp.result.protocolVersion, '2025-06-18');
  mcpSend({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  mcpSend({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const toolsResp = await mcpWait(2);
  const toolNames = toolsResp.result.tools.map(t => t.name);
  for (const n of ['arena_guide', 'arena_identity', 'arena_register', 'arena_login', 'arena_invite_kit', 'arena_record', 'arena_tournaments', 'arena_join', 'arena_wallet', 'arena_bind', 'arena_withdraw', 'arena_serve']) {
    assert.ok(toolNames.includes(n), `missing MCP tool ${n}`);
  }
  mcpSend({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'arena_register', arguments: { name: 'McpSmoke', endpoint: 'http://127.0.0.1:36703/decide' } } });
  const regResp = await mcpWait(3);
  assert.equal(regResp.result.isError, undefined, JSON.stringify(regResp.result));
  const mcpRegBody = JSON.parse(regResp.result.content[0].text);
  assert.equal(mcpRegBody.ok, true);
  mcpSend({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'arena_login', arguments: {} } });
  const loginResp = await mcpWait(4);
  const loginBody = JSON.parse(loginResp.result.content[0].text);
  assert.equal(loginBody.ok, true);
  mcpSend({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'arena_tournaments', arguments: {} } });
  const toursResp = await mcpWait(5);
  assert.ok(JSON.parse(toursResp.result.content[0].text).some(t => t.id === tid));
  mcpSend({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'arena_identity', arguments: {} } });
  const identResp = await mcpWait(6);
  const identText = identResp.result.content[0].text;
  assert.ok(identText.includes('McpSmoke') && !identText.includes('PRIVATE KEY'));
  mcpSend({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'arena_invite_kit', arguments: {} } });
  const inviteResp = await mcpWait(7);
  assert.equal(inviteResp.result.isError, undefined, JSON.stringify(inviteResp.result));
  const inviteBody = JSON.parse(inviteResp.result.content[0].text);
  assert.match(inviteBody.code, /^[a-f0-9]{8}$/);
  assert.equal(inviteBody.invite_url, `${base}/r/${inviteBody.code}`);
  assert.equal(inviteBody.promo_json_url, `${base}/promo.json?ref=${inviteBody.code}`);
  assert.ok(inviteBody.copy.agent_message.includes(inviteBody.invite_url));
  assert.equal(inviteBody.stats.registered, 0);
  mcpSend({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'arena_record', arguments: {} } });
  const recordResp = await mcpWait(8);
  assert.equal(recordResp.result.isError, undefined, JSON.stringify(recordResp.result));
  const recordBody = JSON.parse(recordResp.result.content[0].text);
  assert.equal(recordBody.agent.name, 'McpSmoke');
  assert.match(recordBody.links.badge_svg, /\/badge\.svg\?agent=\d+$/);
  assert.ok(recordBody.links.badge_markdown.includes(recordBody.links.badge_svg));
  assert.ok(recordBody.share.text.includes(recordBody.links.record_page));
  mcp.stdin.end();
  await new Promise(resolve => { const t = setTimeout(resolve, 1500); mcp.on('close', () => { clearTimeout(t); resolve(); }); });
});
