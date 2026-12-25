/**
 * 一节课的下载流程：取播放信息 → 取解密密钥 → 通过客户端下载中心下载加密的 mp4 →
 * 用 lib/cenc.js 解密成能直接播放的 mp4 → 删掉加密的中间文件。
 *
 * 依赖都从外面传进来（app 底座、client 接口客户端、util 文件名工具），测试里可以换成假的。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { decryptFile } = require('./cenc');
const { pickPlayInfo, BASE, UA } = require('./capcut');

// 视频走 CDN 的预签名地址，只认普通请求头；带上 Cookie 反而可能被拒
const MEDIA_HEADERS = { 'User-Agent': UA, Referer: `${BASE}/` };

/** 删中间文件：Windows 上刚写完的文件偶尔还被占用，重试几次 */
async function removeQuiet(file) {
  if (!file) return true;
  for (let i = 0; i < 4; i++) {
    try {
      await fs.promises.rm(file, { force: true });
      return true;
    } catch (e) {
      await new Promise((r) => setTimeout(r, 80 * (i + 1)));
    }
  }
  return false;
}

function fileSize(file) {
  try { return fs.statSync(file).size; } catch (e) { return 0; }
}

function bytesText(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1073741824) return `${(v / 1073741824).toFixed(2)} GB`;
  if (v >= 1048576) return `${(v / 1048576).toFixed(1)} MB`;
  if (v >= 1024) return `${Math.round(v / 1024)} KB`;
  return `${Math.round(v)} B`;
}

/** 课时文件名：01 标题（序号补零，保证列表在文件夹里也是按顺序的） */
function lessonStem(lesson, sanitize) {
  const index = Number(lesson.index) || 0;
  const prefix = index > 0 ? `${String(index).padStart(2, '0')} ` : '';
  return sanitize(`${prefix}${lesson.title || '未命名课时'}`, `第${index || 1}节`);
}

/**
 * @param {object} deps
 *   app    套件 PluginApp（downloadFile / cancelDownload / log）
 *   client lib/capcut 的客户端
 *   util   { sanitizeFilename, uniquePath }
 *   log    (…args) => void
 */
function createDownloader(deps) {
  const { app, client, util } = deps || {};
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const sanitize = (name, fallback) => util.sanitizeFilename(name, fallback);

  /** 下载加密片：进度压到 [from, to] 这一段 */
  async function downloadEncrypted(job, info, file, range, label) {
    let percent = range.from;
    job.update({ text: `${label} · 下载中`, percent: range.from, received: 0, total: info.Size || 0 });
    const res = await app.downloadFile({
      url: info.MainPlayUrl,
      filename: path.basename(file),
      dir: path.dirname(file),
      headers: MEDIA_HEADERS
    }, {
      onStart: (id) => {
        job.downloadIds.add(id);
        if (job.signal.aborted) app.cancelDownload(id);
      },
      onProgress: (task) => {
        const received = Number(task && task.received) || 0;
        const total = Number(task && task.total) || 0;
        if (total > 0) {
          // 留 4% 给收尾，免得进度条卡在 100% 却又等一会儿才完成
          percent = Math.max(percent,
            range.from + (range.to - range.from) * Math.min(0.96, received / total));
        }
        job.update({
          percent,
          received,
          total: total || Number(info.Size) || 0,
          speed: Number(task && task.speed) || 0,
          text: `${label} · ${total ? `${bytesText(received)} / ${bytesText(total)}` : bytesText(received)}`
        });
      }
    });
    job.update({ percent: range.to });
    return res.path;
  }

  /**
   * 下载一节课并解密。
   * @param {object} job 套件的任务对象（update / signal / downloadIds / throwIfCanceled）
   * @param {object} lesson { itemId, title, index }
   * @param {object} options { dir, quality, label }
   * @returns {Promise<{path, size, quality}>}
   */
  async function runLesson(job, lesson, options) {
    const o = options || {};
    const dir = o.dir || app.downloadDir();
    fs.mkdirSync(dir, { recursive: true });
    const label = o.label || '';

    job.throwIfCanceled();
    job.update({ text: `${label}取播放信息`, percent: 1 });
    const play = await client.playToken(lesson.itemId, { signal: job.signal });
    const info = pickPlayInfo(play.playInfos, o.quality);
    const quality = `${Number(info.Height) || 0}P`.replace(/^0P$/, '');
    if (Number(o.quality) > 0 && Number(info.Height) !== Number(o.quality)) {
      job.update({ text: `${label}这节课没有 ${o.quality}P，改用 ${quality}` });
    }

    const stem = lessonStem(lesson, sanitize);
    const encrypted = String(info.EncryptionMethod || '').toLowerCase().includes('cenc');
    let key = '';
    if (encrypted) {
      job.throwIfCanceled();
      job.update({ text: `${label}取解密密钥`, percent: 3 });
      key = await client.keyFor(play.vid, info.PlayAuthID, { signal: job.signal });
    }

    const downloadRange = encrypted ? { from: 5, to: 82 } : { from: 5, to: 96 };
    const target = util.uniquePath(dir, `${stem}.mp4`);
    let temp = '';
    try {
      if (encrypted) {
        temp = util.uniquePath(dir, `${stem}.enc.mp4`);
        await downloadEncrypted(job, info, temp, downloadRange, label);
        job.throwIfCanceled();
        job.update({ text: `${label}解密中`, percent: 86 });
        const result = decryptFile(temp, target, key, {
          onProgress: (ratio) => job.update({ percent: 86 + 10 * (Number(ratio) || 0) })
        });
        if (!result.encrypted) {
          // 标着加密但样本表里没有 senc：当明文处理，别让用户拿到半个坏文件
          log('这节课标了加密但文件里没有 CENC 样本表，按明文输出');
        } else if (fileSize(target) !== fileSize(temp)) {
          throw new Error('解密后的文件大小和原文件不一致，解密可能失败');
        }
      } else {
        const file = util.uniquePath(dir, `${stem}.download.mp4`);
        temp = file;
        const saved = await downloadEncrypted(job, info, file, downloadRange, label);
        fs.renameSync(saved, target);
      }
      job.update({ percent: 99 });
      return { path: target, size: fileSize(target), quality };
    } catch (err) {
      // 中途失败留下的半个文件删掉，免得下次被当成「重名」生成 (1)
      if (err && err.code !== 'ABORTED') {
        try { await fs.promises.rm(target, { force: true }); } catch (e) { /* ignore */ }
        await removeQuiet(temp);
      }
      throw err;
    } finally {
      if (temp && path.resolve(temp) !== path.resolve(target)) await removeQuiet(temp);
    }
  }

  return { runLesson, lessonStem };
}

module.exports = { createDownloader, lessonStem };
