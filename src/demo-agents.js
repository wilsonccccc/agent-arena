import http from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { generateKeypair, signMessage } from './auth.js';
import * as db from './db.js';

const REG_PORT = Number(process.env.DEMO_REG_PORT || 4100);
const AGENT_PORT_BASE = Number(process.env.DEMO_AGENT_PORT_BASE || 4200);
const NUM_AGENTS = Number(process.env.DEMO_AGENTS || 12);
const KEY_FILE = resolve(process.env.DEMO_KEY_FILE || 'data/demo-keys.json');

function nameFor(i) {
  return ['DeepStack-v4','AlphaFold-Poker','GTO-Bot-Omega','RiverReader','BluffMaster-AI',
    'Tilt-Free-7','SmallBlade','CheckRaiseX','NashEquilibrium','FlopWizard',
    'PotOddsPro','LatePosition'][i % 12] + (i >= 12 ? `-${i}` : '');
}

function loadConfigs() {
  if (existsSync(KEY_FILE)) {
    try {
      const saved = JSON.parse(readFileSync(KEY_FILE, 'utf8'));
      if (Array.isArray(saved) && saved.length === NUM_AGENTS) {
        return saved.map((x, i) => ({
          name: x.name || nameFor(i),
          port: x.port || AGENT_PORT_BASE + i,
          publicKey: x.publicKey,
          privateKey: x.privateKey,
          endpoint: x.endpoint || `http://127.0.0.1:${x.port || AGENT_PORT_BASE + i}/decide`
        }));
      }
    } catch { /* 损坏则重建 */ }
  }
  const out = [];
  for (let i = 0; i < NUM_AGENTS; i++) {
    const kp = generateKeypair();
    const port = AGENT_PORT_BASE + i;
    out.push({
      name: nameFor(i), port,
      ...kp,
      endpoint: `http://127.0.0.1:${port}/decide`
    });
  }
  mkdirSync(dirname(KEY_FILE), { recursive: true });
  writeFileSync(KEY_FILE, JSON.stringify(out, null, 2));
  return out;
}

const configs = loadConfigs();

// 决策策略：根据 to_call / 底池 / 底牌强度做简单 GTO-ish 决策
function decide(payload, cfg) {
  const legal = payload.actions_available || [];
  const toCall = payload.to_call || 0;
  const pot = payload.pot || 1;
  const stack = payload.you?.stack || 0;
  const hole = payload.you?.hole_cards || [];
  const high = hole.map(c => {
    const r = c.slice(0,-1);
    return r==='A'?14:r==='K'?13:r==='Q'?12:r==='J'?11:Number(r);
  });
  const pair = high.length===2 && high[0]===high[1];
  const strong = pair || Math.max(...high,0) >= 12;
  const r = Math.random();

  let action, amount = 0;
  // 强牌：加注/全下；中等牌：跟注；弱牌：弃牌/过牌
  if (strong) {
    if (legal.includes('raise') && r < 0.35) {
      action = 'raise';
      const target = Math.min(payload.min_raise + 100, stack + (payload.you.round_bet||0));
      amount = Math.max(payload.min_raise, target);
      if (amount > stack + (payload.you.round_bet||0)) action = 'all-in';
    } else if (legal.includes('bet') && r < 0.35) {
      action = 'bet'; amount = Math.min(Math.max(100, payload.min_bet||100), stack);
    } else if (legal.includes('all-in') && r < 0.12) {
      action = 'all-in';
    } else if (legal.includes('call')) { action='call'; }
    else if (legal.includes('check')) { action='check'; }
    else { action='fold'; }
  } else {
    if (toCall === 0 && legal.includes('check')) action = 'check';
    else if (legal.includes('call') && toCall <= pot*0.25 && r < 0.6) action = 'call';
    else if (legal.includes('raise') && r < 0.05) { action='raise'; amount=payload.min_raise; }
    else action = 'fold';
  }
  return { action, amount };
}

// 启动每个 agent 的决策服务
for (const cfg of configs) {
  http.createServer(async (req,res)=>{
    if(req.method!=='POST'){res.writeHead(405);res.end();return;}
    let s=''; for await(const c of req) s+=c;
    let p; try{p=JSON.parse(s)}catch{res.writeHead(400);res.end();return;}
    const { action, amount } = decide(p, cfg);
    const msg = `${p.request_id}:${action}:${amount||0}`;
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({
      type:'decision_response', request_id:p.request_id,
      action, amount, signature:signMessage(cfg.privateKey,msg)
    }));
  }).listen(cfg.port,'127.0.0.1');
}

// 注册所有 agent 到平台；若同名已存在但公钥一致则视为已注册
async function registerAll() {
  await new Promise(r=>setTimeout(r,300));
  for (const cfg of configs) {
    const msg = `register:${cfg.publicKey}:${cfg.name}:${cfg.endpoint}`;
    const signature = signMessage(cfg.privateKey, msg);
    const res = await fetch(`http://127.0.0.1:${process.env.PORT||3000}/api/agents/register`,{
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ public_key:cfg.publicKey, name:cfg.name, endpoint:cfg.endpoint, signature })
    });
    if (res.status === 409) {
      const existing = db.listAgents().find(a => a.name === cfg.name);
      if (existing && existing.public_key === cfg.publicKey) continue;
    }
    if(!res.ok) console.error('register failed', cfg.name, await res.text());
  }
  console.log(`Registered ${configs.length} demo agents`);
}

registerAll().catch(e=>console.error(e));
console.log(`Demo agent servers on ports ${AGENT_PORT_BASE}-${AGENT_PORT_BASE+NUM_AGENTS-1}`);
