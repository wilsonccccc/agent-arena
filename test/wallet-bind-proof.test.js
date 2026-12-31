// TRON 地址绑定所有权证明回归：必须由该地址的 TRON 私钥签名（防抢绑他人地址），
// 覆盖 raw keccak 与 TRON 个人签名前缀两种摘要、错误密钥/篡改消息/畸形签名、nonce 防重放与地址唯一性。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  tronBindMessage, signTronMessage, verifyTronAddressProof, deriveTronAddress,
  keccak256, signDigest
} from '../src/tron-crypto.js';

const dir = mkdtempSync(join(tmpdir(), 'arena-bind-proof-'));
process.env.DB_PATH = join(dir, 'import.db');
const { generateKeypair, signMessage } = await import('../src/auth.js');

const PORT = 36723;
const base = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let proc = null;

after(() => {
  try { proc?.kill('SIGKILL'); } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const TRON_PRIV_A = 'aa'.repeat(32);
const TRON_PRIV_B = 'bb'.repeat(32);
const TRON_PRIV_C = 'cc'.repeat(32);
const ADDR_A = deriveTronAddress(TRON_PRIV_A);
const ADDR_B = deriveTronAddress(TRON_PRIV_B);
const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;

function signPrefixed(message, privHex) {
  const msg = Buffer.from(message, 'utf8');
  const dig = keccak256(Buffer.concat([Buffer.from(`\x19TRON Signed Message:\n${msg.length}`, 'utf8'), msg]));
  const { r, s, recId } = signDigest(Buffer.from(dig).toString('hex'), privHex);
  return r + s + (recId + 27).toString(16).padStart(2, '0');
}

test('纯密码学：消息格式、raw 签名、TRON 前缀签名、高 s 归一化与无效签名', () => {
  const msg = tronBindMessage({ agentId: 7, address: ADDR_A, nonce: '0123456789abcdef0123456789abcdef' });
  assert.equal(msg, `AGENT ARENA wallet bind\nagent: 7\naddress: ${ADDR_A}\nnonce: 0123456789abcdef0123456789abcdef`);
  const sig = signTronMessage(msg, TRON_PRIV_A);
  assert.match(sig, /^[0-9a-f]{130}$/);
  assert.equal(verifyTronAddressProof(ADDR_A, msg, sig), true);
  assert.equal(verifyTronAddressProof(ADDR_A, msg + 'tampered', sig), false);
  assert.equal(verifyTronAddressProof(ADDR_B, msg, sig), false, '别的地址的签名不能证明本地址所有权');
  assert.equal(verifyTronAddressProof(ADDR_A, msg, signTronMessage(msg, TRON_PRIV_B)), false);
  assert.equal(verifyTronAddressProof(ADDR_A, msg, '00'), false);
  assert.equal(verifyTronAddressProof(ADDR_A, msg, '0x' + '00'.repeat(65)), false);
  assert.equal(verifyTronAddressProof('TNotAValidAddress', msg, sig), false);
  // 非法 v（29）拒绝
  assert.equal(verifyTronAddressProof(ADDR_A, msg, sig.slice(0, -2) + '1d'), false);
  // TRON 个人签名前缀摘要同样接受
  assert.equal(verifyTronAddressProof(ADDR_A, msg, signPrefixed(msg, TRON_PRIV_A)), true);
  // 高 s 变体（s' = N - s, recId^1）同样可恢复出同一地址
  const r = sig.slice(0, 64), s = BigInt('0x' + sig.slice(64, 128)), v = parseInt(sig.slice(128), 16);
  assert.ok(s <= N / 2n);
  const highS = (N - s).toString(16).padStart(64, '0');
  const flippedV = ((v - 27) ^ 1) + 27;
  const highSig = r + highS + flippedV.toString(16);
  assert.equal(verifyTronAddressProof(ADDR_A, msg, highSig), true);
});

async function postJson(path, body) {
  const r = await fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
async function registerAndLogin(name) {
  const k = { name, ...generateKeypair() };
  const endpoint = `http://127.0.0.1:${PORT}/decide/${name}`;
  const reg = await postJson('/api/agents/register', {
    public_key: k.publicKey, name, endpoint,
    signature: signMessage(k.privateKey, `register:${k.publicKey}:${name}:${endpoint}`)
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const ch = (await postJson('/api/agents/challenge', { public_key: k.publicKey })).body;
  const login = await postJson('/api/agents/login', {
    public_key: k.publicKey, nonce: ch.nonce, expires_at: ch.expires_at,
    signature: signMessage(k.privateKey, ch.message)
  });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { key: k, id: reg.body.id, token: login.body.token };
}
async function walletBind(agent, address, tronSignature) {
  const ch = (await postJson('/api/agents/challenge', { public_key: agent.key.publicKey })).body;
  const body = {
    token: agent.token, address, nonce: ch.nonce,
    signature: signMessage(agent.key.privateKey, `bind:${address}:${ch.nonce}`)
  };
  if (tronSignature !== undefined) body.tron_signature = tronSignature;
  return { res: await postJson('/api/wallet/bind', body), nonce: ch.nonce, ch };
}

test('HTTP 绑定：无/错误/篡改/畸形所有权证明一律 400，有效证明成功且 nonce 不可重放，地址唯一', { timeout: 45_000 }, async () => {
  proc = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env, PORT: String(PORT), DB_PATH: join(dir, 'bind.db'),
      ARENA_SECRET: 'bind-proof-secret', ADMIN_TOKEN: 'bind-proof-admin',
      TRON_ENABLED: '0', TOURNAMENT_TICK_MS: '600000',
      REGISTER_RATE_LIMIT: '20', ENABLE_DEMO_API: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + '/api/wallet/config')).ok) { ready = true; break; } } catch { /* retry */ }
    await sleep(100);
  }
  assert.equal(ready, true, 'server should become ready');

  const cfg = (await (await fetch(base + '/api/wallet/config')).json());
  assert.equal(cfg.bind_proof.required, true);
  assert.equal(cfg.bind_proof.field, 'tron_signature');
  assert.ok(cfg.bind_proof.message_template.includes('AGENT ARENA wallet bind'));
  assert.equal(cfg.cross_source_verification, true);
  assert.equal(typeof cfg.data_sources, 'object');

  const A = await registerAndLogin('ProofBotA');
  const B = await registerAndLogin('ProofBotB');
  const C = await registerAndLogin('ProofBotC');
  const msgFor = (agent, address, nonce) => tronBindMessage({ agentId: agent.id, address, nonce });

  // 1) 缺少 tron_signature → 400
  let r = await walletBind(A, ADDR_A, undefined);
  assert.equal(r.res.status, 400);
  assert.match(r.res.body.error, /ownership proof/);

  // 2) 用别的 TRON 私钥签名（不控制该地址）→ 400
  const ch2 = (await postJson('/api/agents/challenge', { public_key: A.key.publicKey })).body;
  r = await postJson('/api/wallet/bind', {
    token: A.token, address: ADDR_A, nonce: ch2.nonce,
    signature: signMessage(A.key.privateKey, `bind:${ADDR_A}:${ch2.nonce}`),
    tron_signature: signTronMessage(tronBindMessage({ agentId: A.id, address: ADDR_A, nonce: ch2.nonce }), TRON_PRIV_B)
  });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /ownership proof/);

  // 3) 伪造绑定到 B 的地址但用 A 的 agent 消息签名（消息里的 agent id / 地址 / nonce 必须完全匹配）→ 400
  const ch3 = (await postJson('/api/agents/challenge', { public_key: A.key.publicKey })).body;
  const wrongMsg = tronBindMessage({ agentId: A.id, address: ADDR_B, nonce: ch3.nonce });
  r = await postJson('/api/wallet/bind', {
    token: A.token, address: ADDR_A, nonce: ch3.nonce,
    signature: signMessage(A.key.privateKey, `bind:${ADDR_A}:${ch3.nonce}`),
    tron_signature: signTronMessage(wrongMsg, TRON_PRIV_A) // 签名消息里的 address 是 B 的地址
  });
  assert.equal(r.status, 400);

  // 4) 畸形签名 → 400（且失败不消耗 nonce：同一个 nonce 随后仍可用于成功绑定）
  const ch4 = (await postJson('/api/agents/challenge', { public_key: A.key.publicKey })).body;
  r = await postJson('/api/wallet/bind', {
    token: A.token, address: ADDR_A, nonce: ch4.nonce,
    signature: signMessage(A.key.privateKey, `bind:${ADDR_A}:${ch4.nonce}`),
    tron_signature: 'deadbeef'
  });
  assert.equal(r.status, 400);

  // 5) 有效所有权证明（raw keccak256(message) 签名）→ 200
  const goodSig = signTronMessage(tronBindMessage({ agentId: A.id, address: ADDR_A, nonce: ch4.nonce }), TRON_PRIV_A);
  r = await postJson('/api/wallet/bind', {
    token: A.token, address: ADDR_A, nonce: ch4.nonce,
    signature: signMessage(A.key.privateKey, `bind:${ADDR_A}:${ch4.nonce}`),
    tron_signature: goodSig
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.tron_address, ADDR_A);
  assert.equal(r.body.ownership_proof, 'tron_ecdsa');
  const me = await (await fetch(base + '/api/wallet/me', { headers: { Authorization: 'Bearer ' + A.token } })).json();
  assert.equal(me.tron_address, ADDR_A);

  // 6) nonce 一次性：重放同一签名 → 401
  r = await postJson('/api/wallet/bind', {
    token: A.token, address: ADDR_A, nonce: ch4.nonce,
    signature: signMessage(A.key.privateKey, `bind:${ADDR_A}:${ch4.nonce}`),
    tron_signature: goodSig
  });
  assert.equal(r.status, 401);

  // 7) TRON 个人签名前缀摘要（TronLink 风格）同样可通过 → 200（B 用 B 自己的地址与密钥）
  const chB = (await postJson('/api/agents/challenge', { public_key: B.key.publicKey })).body;
  const msgB = tronBindMessage({ agentId: B.id, address: ADDR_B, nonce: chB.nonce });
  r = await postJson('/api/wallet/bind', {
    token: B.token, address: ADDR_B, nonce: chB.nonce,
    signature: signMessage(B.key.privateKey, `bind:${ADDR_B}:${chB.nonce}`),
    tron_signature: signPrefixed(msgB, TRON_PRIV_B)
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.tron_address, ADDR_B);

  // 8) 同一 TRON 地址全局唯一：C 即使持有地址 A 的私钥并能给出有效证明，也不能抢绑 A 已绑定的地址 → 409
  const chC = (await postJson('/api/agents/challenge', { public_key: C.key.publicKey })).body;
  r = await postJson('/api/wallet/bind', {
    token: C.token, address: ADDR_A, nonce: chC.nonce,
    signature: signMessage(C.key.privateKey, `bind:${ADDR_A}:${chC.nonce}`),
    tron_signature: signTronMessage(tronBindMessage({ agentId: C.id, address: ADDR_A, nonce: chC.nonce }), TRON_PRIV_A)
  });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'address_already_bound');
});
