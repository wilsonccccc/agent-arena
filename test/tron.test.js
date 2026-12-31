import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  base58CheckEncode, base58CheckDecode, hexAddressToTron, tronAddressToHex,
  isValidTronAddress, keccak256, deriveTronAddress, publicKeyFromPrivate,
  signDigest, signTronRawData, abiEncodeTransfer, TRON_TRANSFER_SELECTOR
} from '../src/tron.js';

const PRIV1 = '0000000000000000000000000000000000000000000000000000000000000001';

test('Keccak-256 标准向量与 TRC20 transfer 选择器', () => {
  assert.equal(Buffer.from(keccak256(Buffer.from(''))).toString('hex'),
    'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.equal(Buffer.from(keccak256(Buffer.from('transfer(address,uint256)'))).toString('hex').slice(0, 8),
    TRON_TRANSFER_SELECTOR);
  assert.equal(TRON_TRANSFER_SELECTOR, 'a9059cbb');
});

test('Tron Base58Check 地址推导与校验', () => {
  // TRON 零地址向量：41 + 20 字节全零
  const zeroHex = '41' + '00'.repeat(20);
  assert.equal(base58CheckEncode(Buffer.from(zeroHex, 'hex')), 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb');
  // 私钥 1 → secp256k1 公钥 keccak 后 20 字节 7e5f... → TRON 地址
  const hex = '41' + '7e5f4552091a69125d5dfcb7b8c2659029395bdf';
  const addr = base58CheckEncode(Buffer.from(hex, 'hex'));
  assert.equal(addr, 'TMVQGm1qAQYVdetCeGRRkTWYYrLXuHK2HC');
  assert.equal(bytesHex(base58CheckDecode(addr)), hex);
  assert.equal(deriveTronAddress(PRIV1), addr);
  assert.equal(tronAddressToHex(addr), '7e5f4552091a69125d5dfcb7b8c2659029395bdf');
  assert.equal(hexAddressToTron('0000000000000000000000007e5f4552091a69125d5dfcb7b8c2659029395bdf'), addr);
  assert.equal(isValidTronAddress(addr), true);
  assert.equal(isValidTronAddress('TMVQGm1qAQYVdetCeGRRkTWYYrLXuHK2HD'), false);
});

function bytesHex(b) { return Buffer.from(b).toString('hex'); }

test('secp256k1 签名可被公钥恢复，且低 S 规范化', () => {
  const pub = publicKeyFromPrivate(PRIV1);
  assert.equal(pub.length, 65);
  assert.equal(pub[0], 0x04);
  const digest = createHash('sha256').update('tron-transfer-test').digest('hex');
  const sig = signDigest(digest, PRIV1);
  assert.equal(sig.r.length, 64);
  assert.equal(sig.s.length, 64);
  assert.ok(sig.recId === 0 || sig.recId === 1);
  // 用独立恢复公式验证签名确实由该私钥产生
  const r = BigInt('0x' + sig.r), s = BigInt('0x' + sig.s), z = BigInt('0x' + digest);
  const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
  const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
  assert.ok(s <= N / 2n, 'low-S');
  const x = r;
  const y2 = ((x * x * x + 7n) % P + P) % P;
  let y = modPowLocal(y2, (P + 1n) / 4n, P);
  if ((y & 1n) !== BigInt(sig.recId)) y = P - y;
  const R = [x, y];
  const sR = mulLocal(s, R, P);
  const zG = mulLocal(z, [0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n,
    0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n], P);
  const negZG = [zG[0], (P - zG[1]) % P];
  const sum = addLocal(sR, negZG, P);
  const Q = mulLocal(modPowLocal(r, N - 2n, N), sum, P);
  assert.equal(Q[0].toString(16).padStart(64, '0'), bytesHex(pub.subarray(1, 33)));
  assert.equal(Q[1].toString(16).padStart(64, '0'), bytesHex(pub.subarray(33, 65)));
});

test('Tron raw_data 签名与 transfer ABI 编码', () => {
  const raw = '0a02081b22080123456789012345654020abcdef';
  const sig = signTronRawData(raw, PRIV1);
  assert.equal(sig.length, 130);
  assert.ok(sig.endsWith('1b') || sig.endsWith('1c'));
  const param = abiEncodeTransfer('TMVQGm1qAQYVdetCeGRRkTWYYrLXuHK2HC', 5_000_000);
  assert.equal(param.length, 136);
  assert.equal(param.slice(0, 8), 'a9059cbb');
  assert.equal(param.slice(8, 72), '0'.repeat(24) + '7e5f4552091a69125d5dfcb7b8c2659029395bdf');
  assert.equal(BigInt('0x' + param.slice(72)), 5_000_000n);
});

function modPowLocal(b, e, m) {
  let r = 1n; b = ((b % m) + m) % m;
  while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; }
  return r;
}
function addLocal(A, B, P) {
  if (!A) return B; if (!B) return A;
  const [x1, y1] = A, [x2, y2] = B;
  if (x1 === x2 && (y1 + y2) % P === 0n) return null;
  const lam = (x1 === x2 && y1 === y2)
    ? (3n * x1 * x1 * modPowLocal(2n * y1, P - 2n, P)) % P
    : (((y2 - y1) % P + P) % P) * modPowLocal(((x2 - x1) % P + P) % P, P - 2n, P) % P;
  const x3 = ((lam * lam - x1 - x2) % P + P) % P;
  return [x3, ((lam * (x1 - x3) - y1) % P + P) % P];
}
function mulLocal(k, Pt, P) {
  let R = null, Q = Pt;
  while (k > 0n) { if (k & 1n) R = addLocal(R, Q, P); Q = addLocal(Q, Q, P); k >>= 1n; }
  return R;
}
