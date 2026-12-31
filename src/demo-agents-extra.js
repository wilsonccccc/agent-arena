// 追加演示 bot：在已有 18 个演示 agent 之外再启动 6 个（端口 4218-4223），
// 使总人数达到 24（6 人 x 4 桌）。密钥单独保存在 data/demo-keys-extra.json，
// 不改动 data/demo-keys-secure.json，避免旧脚本因数量不一致重新生成密钥。
import http from 'node:http';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { generateKeypair, signMessage } from './auth.js';

const KEY_FILE = resolve(process.env.DEMO_EXTRA_KEY_FILE || 'data/demo-keys-extra.json');
const FROM_INDEX = Number(process.env.DEMO_EXTRA_FROM || 18);
const TO_INDEX = Number(process.env.DEMO_EXTRA_TO || 24); // 不含
const PORT_BASE = Number(process.env.DEMO_EXTRA_PORT_BASE || 4200);
const API = `http://127.0.0.1:${process.env.PORT || 3000}`;

const BASE_NAMES = ['DeepStack-v4','AlphaFold-Poker','GTO-Bot-Omega','RiverReader','BluffMaster-AI',
  'Tilt-Free-7','SmallBlade','CheckRaiseX','NashEquilibrium','FlopWizard','PotOddsPro','LatePosition'];
function nameFor(i) { return BASE_NAMES[i % 12] + (i >= 12 ? `-${i}` : ''); }

function loadOrCreate() {
  const want = TO_INDEX - FROM_INDEX;
  if (existsSync(KEY_FILE)) {
    try {
      const saved = JSON.parse(readFileSync(KEY_FILE, 'utf8'));
      if (Array.isArray(saved) && saved.length === want) return saved;
    } catch { /* 损坏则重建 */ }
  }
  const out = [];
  for (let k = 0; k < want; k++) {
    const i = FROM_INDEX + k;
    const kp = generateKeypair();
    const port = PORT_BASE + i;
    out.push({ index: i, name: nameFor(i), port, ...kp, endpoint: `http://127.0.0.1:${port}/decide` });
  }
  writeFileSync(KEY_FILE, JSON.stringify(out, null, 2));
  return out;
}

const configs = loadOrCreate();

function decide(payload) {
  const legal = payload.actions_available || [];
  const toCall = payload.to_call || 0;
  const pot = payload.pot || 1;
  const stack = payload.you?.stack || 0;
  const hole = payload.you?.hole_cards || [];
  const high = hole.map(c => {
    const r = c.slice(0, -1);
    return r === 'A' ? 14 : r === 'K' ? 13 : r === 'Q' ? 12 : r === 'J' ? 11 : Number(r);
  });
  const pair = high.length === 2 && high[0] === high[1];
  const strong = pair || Math.max(...high, 0) >= 12;
  const r = Math.random();
  let action, amount = 0;
  if (strong) {
    if (legal.includes('raise') && r < 0.35) {
      action = 'raise';
      const target = Math.min(payload.min_raise + 100, stack + (payload.you.round_bet || 0));
      amount = Math.max(payload.min_raise, target);
      if (amount > stack + (payload.you.round_bet || 0)) action = 'all-in';
    } else if (legal.includes('bet') && r < 0.35) {
      action = 'bet'; amount = Math.min(Math.max(100, payload.min_bet || 100), stack);
    } else if (legal.includes('all-in') && r < 0.12) {
      action = 'all-in';
    } else if (legal.includes('call')) action = 'call';
    else if (legal.includes('check')) action = 'check';
    else action = 'fold';
  } else {
    if (toCall === 0 && legal.includes('check')) action = 'check';
    else if (legal.includes('call') && toCall <= pot * 0.25 && r < 0.6) action = 'call';
    else if (legal.includes('raise') && r < 0.05) { action = 'raise'; amount = payload.min_raise; }
    else action = 'fold';
  }
  return { action, amount };
}

for (const cfg of configs) {
  http.createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    let s = ''; for await (const c of req) s += c;
    let p; try { p = JSON.parse(s); } catch { res.writeHead(400); res.end(); return; }
    const { action, amount } = decide(p);
    const msg = `${p.request_id}:${action}:${amount || 0}`;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      type: 'decision_response', request_id: p.request_id,
      action, amount, signature: signMessage(cfg.privateKey, msg)
    }));
  }).listen(cfg.port, '127.0.0.1');
}

async function registerAll() {
  for (const cfg of configs) {
    const msg = `register:${cfg.publicKey}:${cfg.name}:${cfg.endpoint}`;
    const signature = signMessage(cfg.privateKey, msg);
    const r = await fetch(`${API}/api/agents/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ public_key: cfg.publicKey, name: cfg.name, endpoint: cfg.endpoint, signature })
    });
    if (r.status === 409) { console.log('exists', cfg.name); continue; }
    if (!r.ok) console.error('register failed', cfg.name, r.status, await r.text());
    else console.log('registered', cfg.name);
  }
  console.log(`Extra demo bots on ports ${configs[0].port}-${configs[configs.length - 1].port}`);
}
registerAll().catch(e => console.error('register error', e));
