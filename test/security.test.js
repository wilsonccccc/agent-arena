import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'arena-security-'));
process.env.DB_PATH = join(dir, 'security.db');
process.env.AGENT_TIMEOUT_MS = '1000';

const dbm = await import('../src/db.js');
const auth = await import('../src/auth.js');
const sec = await import('../src/security.js');
const { makeSeedCommit } = await import('../src/tournament.js');

after(() => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 可能占用 */ }
});

function keypair() {
  return generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
}

test('端点校验：本地 http 允许，公网 http 与私网地址拒绝', async () => {
  const local = await sec.validateEndpoint('http://127.0.0.1:4200/decide');
  assert.equal(local.loopback, true);

  await assert.rejects(() => sec.validateEndpoint('http://example.com/decide'), /https/);
  await assert.rejects(() => sec.validateEndpoint('https://192.168.1.10/decide'), /private/);
  await assert.rejects(() => sec.validateEndpoint('ftp://example.com/decide'), /protocol/);
});

test('频率限制：窗口内超额即拒绝', () => {
  const limiter = new sec.RateLimiter();
  assert.equal(limiter.check('ip:1', 2, 1000, 0).ok, true);
  assert.equal(limiter.check('ip:1', 2, 1000, 10).ok, true);
  assert.equal(limiter.check('ip:1', 2, 1000, 20).ok, false);
});

test('登录挑战：服务端过期时间必须与签名一致', () => {
  const { publicKey, privateKey } = keypair();
  dbm.insertAgent({ public_key: publicKey, name: 'SecTestAgent', endpoint: 'http://127.0.0.1:4299/decide' });

  const ch = auth.issueChallenge(publicKey);
  const sig = sign(null, Buffer.from(ch.message, 'utf8'), privateKey).toString('base64');
  const ok = auth.login(publicKey, ch.nonce, ch.expires_at, sig);
  assert.ok(ok?.token);

  const ch2 = auth.issueChallenge(publicKey);
  const forgedExpiry = ch2.expires_at + 999999;
  const forgedSig = sign(null, Buffer.from(`login:${ch2.nonce}:${forgedExpiry}`, 'utf8'), privateKey).toString('base64');
  assert.equal(auth.login(publicKey, ch2.nonce, forgedExpiry, forgedSig), null);
});

test('决策请求一次性：同一 request_id 只能消费一次', () => {
  const req = dbm.issueDecisionRequest({
    request_id: 'req-once-1', agent_id: 1, hand_id: 'H-SEC-1', expires_at: Date.now() + 60000
  });
  assert.equal(req, true);
  assert.ok(dbm.consumeDecisionRequest('req-once-1', 1));
  assert.equal(dbm.consumeDecisionRequest('req-once-1', 1), null);
  assert.equal(dbm.issueDecisionRequest({
    request_id: 'req-once-1', agent_id: 1, hand_id: 'H-SEC-1', expires_at: Date.now() + 60000
  }), false);
});

test('审计链：追加后可验证，篡改会断裂', () => {
  dbm.appendAudit({ category: 'test', kind: 'audit_append', payload: { value: 1 } });
  dbm.appendAudit({ category: 'test', kind: 'audit_append', payload: { value: 2 } });
  assert.equal(dbm.verifyAuditChain().ok, true);

  const row = dbm.db.prepare('SELECT id FROM audit_log ORDER BY id DESC LIMIT 1').get();
  dbm.db.prepare('UPDATE audit_log SET payload = ? WHERE id = ?')
    .run(JSON.stringify({ value: 999 }), row.id);
  const result = dbm.verifyAuditChain();
  assert.equal(result.ok, false);
  assert.equal(result.broken_at, row.id);
});

test('发牌承诺：依赖 secret，不同 secret 得到不同 seed', () => {
  const a = makeSeedCommit(null, 1000, 'secret-a');
  const b = makeSeedCommit(null, 1000, 'secret-a');
  const c = makeSeedCommit(null, 1000, 'secret-b');
  assert.equal(a.seed, b.seed);
  assert.notEqual(a.seed, c.seed);
  assert.notEqual(a.commit, a.seed);
});
