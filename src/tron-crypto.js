// TRON 密码学基础（零 npm 依赖）：base58check、地址推导、Keccak-256、secp256k1、签名/恢复。
// 纯函数模块，不依赖 db / 网络，SDK / CLI 也可直接引用做地址所有权证明。
import { createHash, randomBytes } from 'node:crypto';

export const TRON_USDT_CONTRACT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'; // 主网官方 USDT，decimals=6
export const TRON_TRANSFER_SELECTOR = 'a9059cbb'; // keccak256('transfer(address,uint256)')[:4]

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const MASK64 = (1n << 64n) - 1n;
const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
const GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;
const G = [GX, GY];
const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808An, 0x8000000080008000n,
  0x000000000000808Bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008An, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000An,
  0x000000008000808Bn, 0x800000000000008Bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800An, 0x800000008000000An,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n
];
const RHO = [
  0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39,
  41, 45, 15, 21, 8, 18, 2, 61, 56, 14
];

function sha256(buf) { return createHash('sha256').update(buf).digest(); }
function hexToBytes(hex) { return Buffer.from(String(hex).replace(/^0x/, ''), 'hex'); }
function bytesToHex(b) { return Buffer.from(b).toString('hex'); }
function rotl64(x, n) { return n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK64; }
function mod(a) { return ((a % P) + P) % P; }
function modN(a) { return ((a % N) + N) % N; }
function modPow(base, exp, m = P) {
  let b = ((base % m) + m) % m, e = exp, r = 1n;
  while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; }
  return r;
}
function inv(a, m = P) { return modPow(a, m - 2n, m); }

// ── Base58Check（Tron 地址：0x41 + 20 字节 + sha256² 前 4 字节） ──
export function base58CheckEncode(buf) {
  const checksum = sha256(sha256(buf)).subarray(0, 4);
  const payload = Buffer.concat([buf, checksum]);
  let num = BigInt('0x' + payload.toString('hex'));
  let out = '';
  while (num > 0n) { const rem = Number(num % 58n); out = B58[rem] + out; num /= 58n; }
  for (const c of payload) { if (c === 0) out = '1' + out; else break; }
  return out;
}
export function base58CheckDecode(str) {
  let num = 0n;
  for (const c of str) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error('invalid base58 char');
    num = num * 58n + BigInt(i);
  }
  let hex = num.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const payload = Buffer.from(hex, 'hex');
  const data = payload.subarray(0, -4), sum = payload.subarray(-4);
  if (!sha256(sha256(data)).subarray(0, 4).equals(sum)) throw new Error('bad base58 checksum');
  return data;
}

export function hexAddressToTron(hex) {
  const h = String(hex).replace(/^0x/, '').padStart(40, '0').slice(-40);
  return base58CheckEncode(Buffer.concat([Buffer.from([0x41]), Buffer.from(h, 'hex')]));
}
export function tronAddressToHex(addr) {
  const raw = base58CheckDecode(addr);
  if (raw.length !== 21 || raw[0] !== 0x41) throw new Error('invalid tron address');
  return bytesToHex(raw.subarray(1));
}
export function isValidTronAddress(addr) {
  if (typeof addr !== 'string' || !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(addr)) return false;
  try { tronAddressToHex(addr); return true; } catch { return false; }
}

// ── Keccak-256（用于函数选择器与以太坊风格地址推导） ──
function keccakF(A) {
  for (let round = 0; round < 24; round++) {
    const C = new Array(5);
    for (let x = 0; x < 5; x++) C[x] = A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20];
    const D = new Array(5);
    for (let x = 0; x < 5; x++) D[x] = C[(x + 4) % 5] ^ rotl64(C[(x + 1) % 5], 1);
    for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) A[x + 5 * y] ^= D[x];
    const B = new Array(25);
    for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) {
      const nx = y, ny = (2 * x + 3 * y) % 5;
      B[nx + 5 * ny] = rotl64(A[x + 5 * y], RHO[x + 5 * y]);
    }
    for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) {
      A[x + 5 * y] = B[x + 5 * y] ^ ((~B[(x + 1) % 5 + 5 * y] & MASK64) & B[(x + 2) % 5 + 5 * y]);
    }
    A[0] ^= RC[round];
  }
}
export function keccak256(input) {
  const bytes = Uint8Array.from(input);
  const rate = 136;
  const padded = new Uint8Array(Math.ceil((bytes.length + 1) / rate) * rate);
  padded.set(bytes);
  padded[bytes.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const A = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let j = 7; j >= 0; j--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + j]);
      A[i] ^= lane;
    }
    keccakF(A);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let lane = A[i];
    for (let j = 0; j < 8; j++) { out[i * 8 + j] = Number(lane & 0xffn); lane >>= 8n; }
  }
  return out;
}

// ── secp256k1 点运算与 ECDSA 签名/恢复 ──
function pointAdd(P1, P2) {
  if (!P1) return P2; if (!P2) return P1;
  const [x1, y1] = P1, [x2, y2] = P2;
  if (x1 === x2 && mod(y1 + y2) === 0n) return null;
  let lam;
  if (x1 === x2 && y1 === y2) lam = mod(3n * x1 * x1 * inv(2n * y1));
  else lam = mod((y2 - y1) * inv(x2 - x1));
  const x3 = mod(lam * lam - x1 - x2);
  return [x3, mod(lam * (x1 - x3) - y1)];
}
function pointMul(k, Pt) {
  let R = null, Q = Pt;
  while (k > 0n) { if (k & 1n) R = pointAdd(R, Q); Q = pointAdd(Q, Q); k >>= 1n; }
  return R;
}
export function publicKeyFromPrivate(privateKeyHex) {
  const d = BigInt('0x' + privateKeyHex);
  if (d <= 0n || d >= N) throw new Error('invalid private key');
  const Q = pointMul(d, G);
  return Buffer.concat([Buffer.from([0x04]),
    Buffer.from(Q[0].toString(16).padStart(64, '0'), 'hex'),
    Buffer.from(Q[1].toString(16).padStart(64, '0'), 'hex')]);
}
export function deriveTronAddress(privateKeyHex) {
  const pub = publicKeyFromPrivate(privateKeyHex);
  const hash = keccak256(pub.subarray(1)); // 去掉 0x04 前缀
  return hexAddressToTron(bytesToHex(hash.subarray(12)));
}
function recoverPubKey(r, s, recId, z) {
  const x = mod(r + (recId >= 2 ? N : 0n));
  if (x >= P) return null;
  const y2 = mod(x * x * x + 7n);
  let y = modPow(y2, (P + 1n) / 4n);
  if (mod(y * y) !== y2) return null;
  if ((y & 1n) !== BigInt(recId & 1)) y = P - y;
  const R = [x, y];
  const sR = pointMul(s, R);
  const zG = pointMul(z, G);
  const negZG = [zG[0], mod(-zG[1])];
  return pointAdd(pointMul(modN(inv(r, N)), pointAdd(sR, negZG)), null);
}
export function signDigest(digestHex, privateKeyHex) {
  const d = BigInt('0x' + privateKeyHex);
  const z = BigInt('0x' + digestHex);
  for (let tries = 0; tries < 64; tries++) {
    const k = (BigInt('0x' + randomBytes(32).toString('hex')) % (N - 1n)) + 1n;
    const R = pointMul(k, G);
    if (!R) continue;
    const r = modN(R[0]);
    if (r === 0n) continue;
    let s = modN(inv(k, N) * (z + r * d));
    if (s === 0n) continue;
    let recId = (R[1] & 1n) ? 1 : 0;
    if (R[0] >= N) recId |= 2;
    if (s > N / 2n) { s = N - s; recId ^= 1; }
    return { r: r.toString(16).padStart(64, '0'), s: s.toString(16).padStart(64, '0'), recId };
  }
  throw new Error('sign failed');
}
export function signTronRawData(rawDataHex, privateKeyHex) {
  const digest = sha256(hexToBytes(rawDataHex));
  const { r, s, recId } = signDigest(bytesToHex(digest), privateKeyHex);
  return r + s + (recId + 27).toString(16).padStart(2, '0');
}
export function abiEncodeTransfer(toTronAddr, amountUnits) {
  const to = tronAddressToHex(toTronAddr).padStart(64, '0');
  const amt = BigInt(amountUnits).toString(16).padStart(64, '0');
  return TRON_TRANSFER_SELECTOR + to + amt;
}

// ── 地址所有权证明：绑定 TRON 地址时必须用该地址的私钥签名，防止抢绑他人地址 ──
export const TRON_BIND_DOMAIN = 'AGENT ARENA wallet bind';

export function tronBindMessage({ agentId, address, nonce }) {
  return `${TRON_BIND_DOMAIN}\nagent: ${agentId}\naddress: ${address}\nnonce: ${nonce}`;
}

function parseTronSignature(signatureHex) {
  const clean = String(signatureHex || '').replace(/^0x/i, '').trim();
  if (!/^[0-9a-fA-F]{130}$/.test(clean)) return null;
  const buf = Buffer.from(clean, 'hex');
  const r = BigInt('0x' + buf.subarray(0, 32).toString('hex'));
  const s = BigInt('0x' + buf.subarray(32, 64).toString('hex'));
  const v = buf[64];
  let recId;
  if (v === 27 || v === 28) recId = v - 27;
  else if (v === 0 || v === 1) recId = v;
  else return null;
  if (r <= 0n || r >= N || s <= 0n || s >= N) return null;
  return { r, s, recId };
}

function addressFromRecoveredPoint(Q) {
  if (!Q) return null;
  const pub = Buffer.concat([
    Buffer.from(Q[0].toString(16).padStart(64, '0'), 'hex'),
    Buffer.from(Q[1].toString(16).padStart(64, '0'), 'hex')
  ]);
  return hexAddressToTron(bytesToHex(keccak256(pub).subarray(12)));
}

// 用 TRON 地址签名（raw keccak256(message)）签出 65 字节 hex 签名（r||s||v，v=27/28）
export function signTronMessage(message, privateKeyHex) {
  const key = String(privateKeyHex || '').trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(key)) throw new Error('invalid private key');
  const d = BigInt('0x' + key);
  if (d <= 0n || d >= N) throw new Error('invalid private key');
  const digest = keccak256(Buffer.from(String(message), 'utf8'));
  const { r, s, recId } = signDigest(bytesToHex(digest), key);
  return r + s + (recId + 27).toString(16).padStart(2, '0');
}

// 验证 address 的控制者确实对 message 签过名。
// 兼容两种摘要：keccak256(message)（raw）与 TRON 个人签名前缀 "\x19TRON Signed Message:\n<len>"。
export function verifyTronAddressProof(address, message, signatureHex) {
  if (!isValidTronAddress(address) || typeof message !== 'string' || typeof signatureHex !== 'string') return false;
  const sig = parseTronSignature(signatureHex);
  if (!sig) return false;
  const msg = Buffer.from(message, 'utf8');
  const prefixed = Buffer.concat([Buffer.from(`\x19TRON Signed Message:\n${msg.length}`, 'utf8'), msg]);
  const digests = [keccak256(msg), keccak256(prefixed)];
  const variants = [{ r: sig.r, s: sig.s, recId: sig.recId }];
  if (sig.s > N / 2n) variants.push({ r: sig.r, s: N - sig.s, recId: sig.recId ^ 1 });
  for (const d of digests) {
    const z = BigInt('0x' + bytesToHex(d));
    for (const v of variants) {
      const addr = addressFromRecoveredPoint(recoverPubKey(v.r, v.s, v.recId, z));
      if (addr && addr === address) return true;
    }
  }
  return false;
}
