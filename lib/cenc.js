/**
 * MP4 的 CENC（AES-CTR）解密。
 *
 * 剪映课堂给的 mp4 是 BSD 的 DASH/CENC 加密片：样本表（stbl）里带 senc，每个样本一个 8 字节 IV，
 * 加密方式 cenc-aes-ctr，密钥来自 license（见 lib/openbox.js）。解密就是把 stbl 里每段样本
 * 用 AES-128-CTR 还原，没有加密的样本（音轨通常是整轨加密，视频常见 subsample）保持原样。
 *
 * 只处理非分片的 mp4（moov/trak/mdia/minf/stbl），剪映课堂的片源就是这种。
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');

/** 按头长度读一个 box 的 size；返回 {size, hdr} */
function boxSize(buf, off, end) {
  let size = buf.readUInt32BE(off);
  let hdr = 8;
  if (size === 1) {
    size = Number(buf.readBigUInt64BE(off + 8));
    hdr = 16;
  } else if (size === 0) {
    size = end - off;
  }
  return { size, hdr };
}

/** 读 [start, end) 里的所有子 box */
function children(buf, start, end) {
  const list = [];
  let off = start;
  while (off + 8 <= end) {
    const { size, hdr } = boxSize(buf, off, end);
    const type = buf.toString('latin1', off + 4, off + 8);
    if (size < hdr || off + size > end) break;
    list.push({ type, start: off, hdr, end: off + size, size });
    off += size;
  }
  return list;
}

const child = (buf, box, type) => children(buf, box.start + box.hdr, box.end).find((x) => x.type === type);
const childrenOf = (buf, box, type) => children(buf, box.start + box.hdr, box.end).filter((x) => x.type === type);

/** 解密一个 trak 的样本表；返回统计信息，没加密就返回 {encrypted:false} */
function decryptTrack(buf, out, stbl, key) {
  const stsz = child(buf, stbl, 'stsz');
  const stsc = child(buf, stbl, 'stsc');
  const stco = child(buf, stbl, 'stco') || child(buf, stbl, 'co64');
  const senc = child(buf, stbl, 'senc');
  if (!senc) return { encrypted: false };
  if (!stsz || !stsc || !stco) throw new Error('mp4 样本表不完整，没法解密');

  // 每个样本的大小
  const header = stsz.start + stsz.hdr;
  const constantSize = buf.readUInt32BE(header + 4);
  const count = buf.readUInt32BE(header + 8);
  const sizes = new Uint32Array(count);
  if (constantSize === 0) {
    for (let i = 0; i < count; i++) sizes[i] = buf.readUInt32BE(header + 12 + i * 4);
  } else {
    sizes.fill(constantSize);
  }

  // 每个 chunk 的起始偏移
  const coHeader = stco.start + stco.hdr;
  const chunks = buf.readUInt32BE(coHeader + 4);
  const offsets = [];
  for (let i = 0; i < chunks; i++) {
    offsets.push(stco.type === 'co64'
      ? Number(buf.readBigUInt64BE(coHeader + 8 + i * 8))
      : buf.readUInt32BE(coHeader + 8 + i * 4));
  }

  // chunk → 样本数 的映射表
  const scHeader = stsc.start + stsc.hdr;
  const scCount = buf.readUInt32BE(scHeader + 4);
  const entries = [];
  for (let i = 0; i < scCount; i++) {
    entries.push({
      first: buf.readUInt32BE(scHeader + 8 + i * 12),
      perChunk: buf.readUInt32BE(scHeader + 12 + i * 12)
    });
  }
  const perChunkFor = (chunkIndex) => {
    let n = entries.length ? entries[0].perChunk : 0;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (chunkIndex + 1 >= entries[i].first) {
        n = entries[i].perChunk;
        break;
      }
    }
    return n;
  };

  // senc：IV + （可选）subsample 表
  const sencHeader = senc.start + senc.hdr;
  const flags = buf.readUInt32BE(sencHeader) & 0xffffff;
  const n = buf.readUInt32BE(sencHeader + 4);
  let cursor = sencHeader + 8;
  const samples = [];
  for (let i = 0; i < n; i++) {
    if (cursor + 8 > senc.end) throw new Error('mp4 的 senc 被截断了');
    const iv = Buffer.from(buf.subarray(cursor, cursor + 8));
    cursor += 8;
    const subs = [];
    if (flags & 2) {
      if (cursor + 2 > senc.end) throw new Error('mp4 的 senc 被截断了');
      const subsCount = buf.readUInt16BE(cursor);
      cursor += 2;
      for (let j = 0; j < subsCount; j++) {
        subs.push({ clear: buf.readUInt16BE(cursor), prot: buf.readUInt32BE(cursor + 2) });
        cursor += 6;
      }
    }
    samples.push({ iv, subs });
  }

  let sampleIndex = 0;
  let decrypted = 0;
  let subsamples = 0;
  for (let chunkIndex = 0; chunkIndex < chunks && sampleIndex < count; chunkIndex++) {
    const perChunk = perChunkFor(chunkIndex);
    let off = offsets[chunkIndex];
    for (let j = 0; j < perChunk && sampleIndex < count; j++) {
      const size = sizes[sampleIndex];
      const sample = samples[sampleIndex];
      if (sample && size > 0) {
        // CTR 的 IV 只有 8 字节，16 字节计数器的高 8 字节补零
        const iv16 = Buffer.alloc(16);
        sample.iv.copy(iv16, 0);
        const decipher = crypto.createDecipheriv('aes-128-ctr', key, iv16);
        if (!sample.subs.length) {
          decipher.update(buf.subarray(off, off + size)).copy(out, off);
        } else {
          // 每个 sample 里「明文段 + 加密段」交替；明文段不喂给 CTR，计数器只走过加密段
          let p = off;
          for (const sub of sample.subs) {
            p += sub.clear;
            if (sub.prot > 0 && p + sub.prot <= off + size) {
              decipher.update(buf.subarray(p, p + sub.prot)).copy(out, p);
              p += sub.prot;
            }
          }
          subsamples++;
        }
        decrypted++;
      }
      off += size;
      sampleIndex++;
    }
  }
  return { encrypted: true, samples: sampleIndex, expected: count, decrypted, flags, subsamples };
}

/**
 * 解密整个文件。
 * @param {string} input 加密的 mp4 路径
 * @param {string} output 解密后的 mp4 路径
 * @param {string} keyHex AES-128 密钥（十六进制）
 * @param {object} [options] { onProgress(ratio) }
 * @returns {{ encrypted: boolean, tracks: object[], total: number, decrypted: number }}
 */
function decryptFile(input, output, keyHex, options) {
  const o = options || {};
  const report = typeof o.onProgress === 'function' ? o.onProgress : null;
  const buf = fs.readFileSync(input);
  const out = Buffer.from(buf);
  const top = children(buf, 0, buf.length);
  const moov = top.find((x) => x.type === 'moov');
  if (!moov) throw new Error('不是有效的 mp4：找不到 moov');
  let key;
  try {
    key = Buffer.from(String(keyHex || ''), 'hex');
  } catch (e) {
    throw new Error('解密密钥格式不对');
  }
  if (key.length !== 16) throw new Error('解密密钥长度不对');

  const traks = childrenOf(buf, moov, 'trak');
  const tracks = [];
  let done = 0;
  for (const trak of traks) {
    const mdia = child(buf, trak, 'mdia');
    const handler = mdia && child(buf, mdia, 'hdlr');
    let kind = '';
    if (handler && handler.start + handler.hdr + 12 <= buf.length) {
      kind = buf.toString('latin1', handler.start + handler.hdr + 8, handler.start + handler.hdr + 12);
    }
    const minf = mdia && child(buf, mdia, 'minf');
    const stbl = minf && child(buf, minf, 'stbl');
    let info;
    try {
      info = stbl ? decryptTrack(buf, out, stbl, key) : { encrypted: false };
    } catch (err) {
      throw new Error(`${kind === 'vide' ? '视频' : kind === 'soun' ? '音频' : '这个'}轨道解密失败：${err.message}`);
    }
    tracks.push(Object.assign({ kind }, info));
    done++;
    if (report) report(done / Math.max(1, traks.length));
  }

  // 没有任何加密轨道：原样输出（有的课是明文 mp4）
  const encrypted = tracks.some((t) => t.encrypted);
  fs.writeFileSync(output, encrypted ? out : buf);
  const total = tracks.reduce((s, t) => s + (t.expected || 0), 0);
  const decrypted = tracks.reduce((s, t) => s + (t.decrypted || 0), 0);
  return { encrypted, tracks, total, decrypted };
}

module.exports = { decryptFile };
