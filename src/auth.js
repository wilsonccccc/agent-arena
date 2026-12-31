import {
  generateKeyPairSync, sign, verify, randomBytes, createHash
} from 'node:crypto';
import * as db from './db.js';

const TOKEN_TTL = 1000 * 60 * 60 * 24;

export function generateKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  return { publicKey, privateKey };
}

export function signMessage(privateKeyPem, message) {
  return sign(null, Buffer.from(message, 'utf8'), privateKeyPem).toString('base64');
}

export function verifySignature(publicKeyPem, message, signatureB64) {
  try {
    return verify(null, Buffer.from(message, 'utf8'), publicKeyPem, Buffer.from(signatureB64, 'base64'));
  } catch { return false; }
}

// 注册：验证对固定文本的签名
export function verifyRegister(payload, signature) {
  const msg = `register:${payload.public_key}:${payload.name}:${payload.endpoint}`;
  return verifySignature(payload.public_key, msg, signature);
}

// 挑战-登录
export function issueChallenge(public_key) {
  const nonce = randomBytes(16).toString('hex');
  const expires = Date.now() + 5 * 60 * 1000;
  db.saveChallenge(nonce, public_key, expires);
  return { nonce, expires_at: expires, message: `login:${nonce}:${expires}` };
}

export function login(public_key, nonce, expires_at, signature) {
  const row = db.consumeChallenge(nonce);
  if (!row || row.public_key !== public_key) return null;
  // 过期时间以服务端签发为准，客户端回传值必须一致
  const issuedExpires = Number(row.expires_at);
  if (!Number.isFinite(issuedExpires) || Date.now() > issuedExpires) return null;
  if (Number(expires_at) !== issuedExpires) return null;
  const msg = `login:${nonce}:${issuedExpires}`;
  if (!verifySignature(public_key, msg, signature)) return null;

  const agent = db.getAgentByPubkey(public_key);
  if (!agent) return null;
  const token = randomBytes(24).toString('hex');
  db.saveToken(token, agent.id, Date.now() + TOKEN_TTL);
  db.appendAudit({
    category: 'auth', actor_id: agent.id, kind: 'login',
    payload: { nonce, token_fingerprint: createHash('sha256').update(token).digest('hex').slice(0, 12) }
  });
  return { token, agent };
}

export function authFromToken(token) {
  return db.getToken(token);
}

export function hashPublicKey(pem) {
  return createHash('sha256').update(pem).digest('hex').slice(0, 8).toUpperCase();
}
