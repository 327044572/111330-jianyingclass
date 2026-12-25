/**
 * 剪映课堂的 DRM 授权串（play_licenses 返回的那串 base64）里包着 AES 密钥，
 * 网页播放器用一个叫 openBox 的 asm.js 函数把它解出来。这里用同样的算法在 JS 里解。
 *
 * 反推过程见 README 的「原理」：播放器拿到 license → openBox → 密钥（十六进制字符串）→
 * CENC AES-CTR 逐样本解密。算法是纯算术，不依赖 wasm，原样移植过来即可。
 */

'use strict';

/** 按 Intel 的约定把字节取成有符号值（asm.js 里都是 8 位整数运算） */
function s8(x) {
  const v = x & 0xff;
  return v < 128 ? v : v - 256;
}

/** 一个 8 位整数里 1 的个数 */
function popcount(x) {
  let n = 0;
  let v = x & 0xff;
  while (v) {
    v &= v - 1;
    n++;
  }
  return n;
}

/** 十六进制字符 → 数字；不是十六进制返回 -1 */
function hexval(ch) {
  const d = ch - 48;
  if ((d & 0xff) <= 9) return d;
  if (((ch - 97) & 0xff) < 26) return ch - 87;
  return -1;
}

const KEY_RE = /^[0-9a-f]{16,64}$/;

/**
 * 把 play_licenses 里拿到的一串字节（base64）解成 AES 密钥。
 * @param {string} blob base64 字符串（license 响应里的值）
 * @returns {string} 小写十六进制的密钥
 */
function licenseKey(blob) {
  const raw = Buffer.from(String(blob || ''), 'base64');
  if (raw.length < 8) throw new Error('授权串太短，读不出密钥');
  const t = raw.length;
  const c0 = s8(raw[0] ^ raw[1] ^ raw[2]);
  const L = 47 + (t - c0);
  if (L < 4 || L > t - 1) throw new Error('授权串格式不对，读不出密钥');
  // 平移一位：out[k] = raw[k + 1]
  const out = new Uint8Array(raw.subarray(1, 1 + L));
  // 逐字节和一个会滚动的状态做异或、再叠加位计数；奇偶两路各留一个上一字节当状态
  let iC = 85;
  let oC = 250;
  for (let n = 0; n < L; n++) {
    const r = n & 1;
    const s = out[n];
    out[n] = s8(popcount(n) + 21 + s8(s ^ (r ? iC : oC)));
    if (r) iC = s;
    else oC = s;
  }
  const r = hexval(out[0]);
  if (r < 0 || r >= L - 1) throw new Error('授权串格式不对，读不出密钥');
  let key = '';
  for (let i = 0; i < L - r - 1; i++) {
    const ch = out[1 + i];
    // 密钥只可能是十六进制字符；出现别的说明算法或输入不对
    if (hexval(ch) < 0) throw new Error('授权串解出来的不是密钥');
    key += String.fromCharCode(ch);
  }
  if (!KEY_RE.test(key) || key.length % 2 !== 0) throw new Error('授权串解出来的密钥长度不对');
  return key;
}

module.exports = { licenseKey, _internal: { s8, popcount, hexval } };
