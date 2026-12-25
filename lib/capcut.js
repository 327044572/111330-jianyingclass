/**
 * 剪映创作课堂（capcut.cn /learning）的接口客户端。
 *
 * 页面调的是 /lv/v1/web/learning/* 这几个接口，都要求一组自定义签名头：
 *   sign = md5("9e2c|" + 请求路径的最后 7 个字符 + "|5|" + appvr + "|" + 当前秒 ||11ac)
 *   appvr / sign / pf / sign-ver / device-time
 * 拿到这个头就不需要网页的 X-Bogus、_signature、msToken（那些是 webmssdk 给普通 XHR 补的）。
 *
 * 一次下载要走的链路：
 *   get_topic_content  课程 → 课时列表（web_id 当 item_id）
 *   get_play_token     课时 → vid + play_auth_token
 *   play_auth_token    解出 GetPlayInfo 的预签名查询串 → vod.bytedanceapi.com 拿各路清晰度
 *   play_licenses      vid + kid → 授权串 → openbox.licenseKey → AES 密钥
 *   MainPlayUrl        加密的 mp4（下载后交给 lib/cenc.js 解密）
 *
 * 免费课程不登录也能走完；付费课程要带上 capcut.cn 的登录 Cookie（4015 / 1170 就是没权限）。
 */

'use strict';

const crypto = require('crypto');
const { licenseKey } = require('./openbox');

const BASE = 'https://www.capcut.cn';
const VOD = 'https://vod.bytedanceapi.com/?';
const APPVR = '8.0.0';
const PAGE_SIZE = 20;
const MAX_PAGES = 20;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
  + 'Chrome/138.0.0.0 Safari/537.36';

function userError(message, code) {
  const err = new Error(message);
  err.code = code || 'INVALID';
  return err;
}

function md5(text) {
  return crypto.createHash('md5').update(text).digest('hex');
}

/**
 * 算出接口要求的签名头。
 * @param {string} path 请求路径（含 /lv/v1/...，可以带查询串）
 * @param {number} [nowSec] 秒级时间戳，默认当前时间
 */
function signHeaders(path, nowSec) {
  const time = String(Math.floor(Number(nowSec) || Date.now() / 1000));
  const sign = md5(`9e2c|${String(path).slice(-7)}|5|${APPVR}|${time}||11ac`);
  return {
    'Content-Type': 'application/json',
    appvr: APPVR,
    sign,
    pf: '5',
    'sign-ver': '1',
    'device-time': time
  };
}

/**
 * 从用户粘贴的内容里认出课程 ID。
 * 支持：topic_detail 链接、手机端分享文案、直接粘 ID。
 * @returns {{ topicId: string, lessonIndex: number }}
 */
function parseCourseUrl(input) {
  const text = String(input == null ? '' : input).trim();
  if (!text) throw userError('请先粘贴课程链接');
  const byUrl = text.match(/capcut\.cn\/[^\s"'<>]*?(?:topic_detail|topic)\/(\d{10,})(?:\/(\d+))?/i);
  if (byUrl) {
    return { topicId: byUrl[1], lessonIndex: Number(byUrl[2]) || 0 };
  }
  if (/^\d{10,}$/.test(text)) return { topicId: text, lessonIndex: 0 };
  const loose = text.match(/(?:topic_id|id)=(\d{10,})/i);
  if (loose) return { topicId: loose[1], lessonIndex: 0 };
  throw userError('没认出课程 ID：请粘贴剪映创作课堂的课程链接（含 topic_detail 后面的数字）');
}

/** 课时标题：优先短标题（课程目录里显示的那个），没有再用长标题 */
function lessonTitle(template) {
  const short = String(template.short_title || '').trim();
  const long = String(template.title || '').trim();
  return short || long || '未命名课时';
}

function seconds(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n / 1000);
}

/** 从 PlayInfoList 里挑一档；quality 传 'auto' 或具体高度 */
function pickPlayInfo(list, quality) {
  const infos = (list || []).filter((x) => x && x.MainPlayUrl);
  if (!infos.length) throw userError('这节课没有拿到播放地址，可能没有观看权限');
  const wanted = Number(quality);
  if (Number.isFinite(wanted) && wanted > 0) {
    const exact = infos.find((x) => Number(x.Height) === wanted);
    if (exact) return exact;
  }
  // auto 或指定档位不存在时给最高的一档
  return infos.slice().sort((a, b) => (Number(b.Height) || 0) - (Number(a.Height) || 0))[0];
}

/** PlayInfoList → 界面上的清晰度列表（高度去重，从高到低） */
function qualitiesOf(list) {
  const seen = new Map();
  for (const info of list || []) {
    if (!info || !info.MainPlayUrl) continue;
    const height = Number(info.Height) || 0;
    if (!height) continue;
    const item = { height, label: `${height}P`, size: Number(info.Size) || 0 };
    const prev = seen.get(height);
    // 同一高度有多档码率时留体积最大的那档
    if (!prev || item.size > prev.size) seen.set(height, item);
  }
  return Array.from(seen.values()).sort((a, b) => b.height - a.height);
}

/**
 * @param {object} deps
 *   http   kit 的 createHttp()（有 request / text / json）
 *   cookie () => string 当前登录态要带的 Cookie 请求头
 *   log    (…args) => void 可选，出错时记日志（不要往日志里塞 Cookie）
 */
function createClient(deps) {
  const d = deps || {};
  const http = d.http;
  if (!http || typeof http.request !== 'function') throw new Error('缺少 http 依赖');
  const cookieOf = typeof d.cookie === 'function' ? d.cookie : () => '';
  const log = typeof d.log === 'function' ? d.log : () => {};

  function baseHeaders(extra) {
    const cookie = cookieOf();
    const headers = Object.assign({
      'User-Agent': UA,
      Origin: BASE,
      Referer: `${BASE}/learning/`
    }, extra || {});
    if (cookie) headers.Cookie = cookie;
    return headers;
  }

  /** 调一个 /lv/v1 接口；ret 不是 0 就按错误码翻成人话 */
  async function api(path, body, options) {
    const o = options || {};
    const attempts = Number(o.attempts) || 2;
    let last = null;
    for (let i = 0; i < attempts; i++) {
      const headers = baseHeaders(signHeaders(path));
      const res = await http.request(`${BASE}${path}`, {
        method: 'POST',
        headers,
        json: body || {},
        timeout: Number(o.timeout) || 20000,
        signal: o.signal,
        responseType: 'json'
      });
      const data = res && res.data;
      if (!data || typeof data !== 'object') {
        last = userError(`接口返回异常（HTTP ${res && res.status}）`, 'HTTP_ERROR');
      } else {
        const ret = String(data.ret === undefined ? '' : data.ret);
        if (ret === '0') return data;
        last = apiError(ret, data.errmsg);
        // 1170 / 1014 是「这次没给」类的瞬时错误（限流、凭证还没准备好），等一会儿再试
        if ((ret === '1170' || ret === '1014') && i + 1 < attempts) {
          await sleep(1200, o.signal);
          continue;
        }
        throw last;
      }
    }
    throw last || userError('接口请求失败', 'HTTP_ERROR');
  }

  function apiError(ret, errmsg) {
    const msg = String(errmsg || '');
    if (ret === '1015') return userError('剪映这边看还没登录：付费课程要登录后才能取播放凭证，点右上角「登录剪映」', 'LOGIN_REQUIRED');
    if (ret === '1014') return userError('剪映接口暂时繁忙，稍后重试', 'BUSY');
    if (ret === '1170') return userError('没有拿到这节课的播放凭证：可能是付费课程还没登录，或这节课不允许下载', 'NO_TOKEN');
    if (ret === '1129') return userError('课程内容读取失败：链接里的课程可能已下架', 'NO_TOPIC');
    return userError(`剪映接口返回错误（${ret}${msg ? `：${msg}` : ''}）`, 'API_ERROR');
  }

  /** 课程内容：翻页取全部课时 */
  async function topicContent(topicId, options) {
    const o = options || {};
    const lessons = [];
    let cursor = 0;
    let topicType = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await api('/lv/v1/web/learning/topic/get_topic_content', {
        id: String(topicId),
        cursor,
        count: PAGE_SIZE,
        enter_from: ''
      }, { signal: o.signal });
      const body = data.data || {};
      if (!topicType) topicType = Number(body.topic_type) || 0;
      const collections = Array.isArray(body.collections) ? body.collections : [];
      for (const collection of collections) {
        const t = collection && collection.data && collection.data.template;
        if (!t) continue;
        const itemId = String(t.web_id || t.id || '').trim();
        if (!itemId) continue;
        lessons.push({
          index: lessons.length + 1,
          itemId,
          title: lessonTitle(t),
          duration: seconds(t.duration),
          cover: String(t.optimized_cover_url || t.cover_url || ''),
          paid: !!t.is_from_paid_topic,
          canPlay: t.can_play === undefined ? true : !!t.can_play
        });
      }
      if (typeof o.onProgress === 'function') o.onProgress({ loaded: lessons.length, page: page + 1 });
      cursor = Number(body.new_cursor) || 0;
      if (!body.has_more || !collections.length) break;
    }
    if (!lessons.length) {
      throw userError('这个课程里没读到课时：请确认链接是剪映创作课堂的课程页（topic_detail）', 'NO_LESSON');
    }
    return { topicId: String(topicId), topicType, lessons };
  }

  /** 课时 → vid + 预签名的播放信息查询串 */
  async function playToken(itemId, options) {
    const o = options || {};
    // 这个接口偶尔会抽风给 1170（同一秒内反复请求也可能触发），多试两次
    const data = await api('/lv/v1/web/learning/get_play_token', { item_id: String(itemId) },
      { signal: o.signal, attempts: 3 });
    const body = data.data || {};
    const token = String(body.play_auth_token || '');
    if (!token) throw userError('这节课没给播放凭证（可能没有观看权限）', 'NO_TOKEN');
    let query = '';
    try {
      const decoded = JSON.parse(Buffer.from(token, 'base64').toString('utf8'));
      query = String(decoded.GetPlayInfoToken || '');
    } catch (e) {
      query = '';
    }
    if (!query) throw userError('播放凭证解析失败', 'TOKEN_BAD');
    const res = await http.request(`${VOD}${query}`, {
      method: 'GET',
      headers: baseHeaders({ Referer: `${BASE}/` }),
      responseType: 'json',
      timeout: 20000,
      signal: o.signal
    });
    const result = res && res.data && res.data.Result;
    const info = (result && result.Data) || {};
    const list = Array.isArray(info.PlayInfoList) ? info.PlayInfoList : [];
    if (!list.length) throw userError('没拿到可用的播放地址', 'NO_PLAYINFO');
    return {
      vid: String(body.vid || info.VideoID || ''),
      duration: Number(info.Duration) || 0,
      cover: String(info.CoverUrl || ''),
      playInfos: list,
      qualities: qualitiesOf(list)
    };
  }

  /** vid + kid → AES 密钥（十六进制）；播放器就是拿这串授权 blob 解出密钥 */
  async function keyFor(vid, kid, options) {
    if (!vid || !kid) throw userError('缺少解密所需的信息', 'NO_KEY');
    const o = options || {};
    const res = await http.request(`${BASE}/video/drm/v1/play_licenses`, {
      method: 'POST',
      headers: baseHeaders({ 'Content-Type': 'application/json' }),
      json: { drm_type: '22', license_request: [{ vid: String(vid), kids: [String(kid)] }] },
      responseType: 'json',
      timeout: 20000,
      signal: o.signal
    });
    const body = res && res.data;
    const lic = body && body.play_licenses && body.play_licenses[String(vid)] && body.play_licenses[String(vid)][String(kid)];
    if (!lic) {
      const code = body && body.base_resp && body.base_resp.code;
      throw userError(`没拿到解密授权${code ? `（${code}）` : ''}`, 'NO_LICENSE');
    }
    try {
      return licenseKey(lic);
    } catch (err) {
      log('授权串解不出来:', err.message);
      throw userError('解密授权解不出来，这个视频可能换了加密方式', 'LICENSE_BAD');
    }
  }

  return { api, topicContent, playToken, keyFor, baseHeaders };
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(Object.assign(new Error('已取消'), { code: 'ABORTED' }));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, Number(ms) || 0));
    function onAbort() {
      clearTimeout(timer);
      reject(Object.assign(new Error('已取消'), { code: 'ABORTED' }));
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

module.exports = {
  BASE, VOD, APPVR, UA,
  signHeaders,
  parseCourseUrl,
  pickPlayInfo,
  qualitiesOf,
  createClient,
  lessonTitle,
  seconds,
  userError
};
