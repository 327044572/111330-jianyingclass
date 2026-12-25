'use strict';

const { createApp } = require('./kit/main/app');
const util = require('./kit/main/util');
const { createClient, parseCourseUrl, signHeaders, BASE, UA } = require('./lib/capcut');
const { createDownloader } = require('./lib/download');

const STATUS_PATH = '/lv/v1/web/learning/learning_center/get_status';
const MAX_LESSONS = 200;
const CRED_TTL_MS = 60 * 1000;

/** 页面传来的课时只认这几个字段；下载要用的信息全部由主进程重新向接口要，不信任页面 */
function sanitizeLesson(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const itemId = String(raw.itemId || '').trim();
  if (!/^\d{6,}$/.test(itemId)) return null;
  return {
    itemId,
    index: Math.max(0, Math.floor(Number(raw.index) || 0)),
    title: String(raw.title || '').slice(0, 120) || '未命名课时',
    duration: Math.max(0, Math.floor(Number(raw.duration) || 0)),
    cover: typeof raw.cover === 'string' && raw.cover.startsWith('https://') ? raw.cover : ''
  };
}

module.exports = createApp({
  title: '剪映创作课堂下载',
  page: 'ui/index.html',
  width: 1080,
  height: 720,
  minWidth: 900,
  minHeight: 600,
  hosts: ['capcut.cn'],
  tools: [],
  settings: {
    quality: 'auto',      // 'auto' 或具体高度（720 = 720P）
    concurrency: 2
  },
  login: {
    url: 'https://www.capcut.cn/learning/',
    cookieUrl: 'https://www.capcut.cn',
    // 拿「学习中心状态」判断登录：没登录时它会返回 ret 1015
    check: async (app, cookie) => {
      if (!cookie) return { loggedIn: false };
      try {
        const res = await app.http.request(`${BASE}${STATUS_PATH}`, {
          method: 'POST',
          headers: Object.assign(signHeaders(STATUS_PATH), {
            'User-Agent': UA,
            Origin: BASE,
            Referer: `${BASE}/learning/`,
            Cookie: cookie
          }),
          json: {},
          responseType: 'json',
          timeout: 12000
        });
        const body = (res && res.data) || {};
        if (String(body.ret) !== '0') return { loggedIn: false };
        const d = body.data || {};
        return { loggedIn: true, name: String(d.nickname || d.user_name || d.name || '') };
      } catch (e) {
        return { loggedIn: false };
      }
    }
  },
  setup(app) {
    // 登录态 Cookie 只在主进程里用；缓存一分钟，别每个请求都去读一遍
    const cache = { cookie: '', at: 0 };
    const cookieOf = () => cache.cookie;

    async function refreshCredentials() {
      const source = String(app.settings.get('accountSource') || 'none');
      if (source === 'none') {
        cache.cookie = '';
        cache.at = Date.now();
        return '';
      }
      if (Date.now() - cache.at < CRED_TTL_MS) return cache.cookie;
      try {
        const cred = await app.credentials(BASE);
        cache.cookie = String((cred && cred.cookie) || '');
      } catch (e) {
        cache.cookie = '';
      }
      cache.at = Date.now();
      return cache.cookie;
    }

    const client = createClient({
      http: app.http,
      cookie: cookieOf,
      log: (...args) => app.log(...args)
    });
    const downloader = createDownloader({
      app,
      client,
      util,
      log: (...args) => app.log(...args)
    });

    // 账号互通：客户端登录用户与会员（需要 membership:read）
    app.handle('me', async () => {
      if (!app.ctx.host.supports('membership:read')) return { loggedIn: false };
      return app.ctx.host.license.session();
    });
    if (app.ctx.host.supports('membership:read') && app.ctx.host.supports('events:subscribe')) {
      const off = app.ctx.host.on('license:changed', (event) => app.emit('license', event));
      app.onDispose(off);
    }

    /** 解析课程：课程 ID → 课时列表 */
    app.handle('course.parse', async (payload) => {
      let parsed;
      try {
        parsed = parseCourseUrl((payload && payload.url) || '');
      } catch (err) {
        throw util.userError(err.message);
      }
      cache.at = 0;
      await refreshCredentials();
      app.log(`解析课程 ${parsed.topicId}`);
      const content = await client.topicContent(parsed.topicId, {
        onProgress: (p) => app.emit('parse-progress', p)
      });
      return {
        topicId: content.topicId,
        topicType: content.topicType,
        defaultFolder: `剪映创作课堂_${content.topicId}`,
        url: `${BASE}/learning/topic_detail/${content.topicId}`,
        lessons: content.lessons
      };
    });

    /** 下载选中的课时：每节一个任务 */
    app.handle('course.download', async (payload) => {
      const p = payload || {};
      const lessons = (Array.isArray(p.lessons) ? p.lessons : [])
        .map(sanitizeLesson).filter(Boolean).slice(0, MAX_LESSONS);
      if (!lessons.length) throw util.userError('请先勾选要下载的课时');
      const topicId = /^\d{6,}$/.test(String(p.topicId || '')) ? String(p.topicId) : '';
      if (!topicId) throw util.userError('少了课程 ID，请重新解析一次');
      cache.at = 0;
      await refreshCredentials();

      const fallback = `剪映创作课堂_${topicId}`;
      const folder = util.sanitizeFilename(String(p.folder || '').trim() || fallback, fallback);
      const dir = app.subDir(folder);
      const quality = Number(p.quality) > 0 ? Number(p.quality) : 'auto';
      const limit = util.createLimiter(
        Math.max(1, Math.min(5, Number(app.settings.get('concurrency')) || 2))
      );

      const batch = {};
      for (const lesson of lessons) {
        const title = lesson.index ? `第${lesson.index}节 ${lesson.title}` : lesson.title;
        batch[lesson.itemId] = app.jobs.start({
          title,
          kind: 'video',
          source: '剪映创作课堂',
          cover: lesson.cover,
          meta: {
            url: `${BASE}/learning/topic_detail/${topicId}`,
            key: `jianying:${lesson.itemId}`
          },
          retry: { name: 'course.download', payload: { topicId, folder, quality, lessons: [lesson] } }
        }, (job) => limit(async () => {
          if (job.signal.aborted) job.throwIfCanceled();
          job.update({ text: '准备中', percent: 0 });
          return downloader.runLesson(job, lesson, { dir, quality });
        }));
      }
      return { started: lessons.length, dir, jobs: Object.values(batch) };
    });

    /** 换了账号或保存目录就丢掉登录缓存，下一次请求用新 Cookie */
    const previousSettingsSet = app.fns.get('kit:settings.set');
    app.handle('kit:settings.set', async (patch) => {
      const out = previousSettingsSet ? await previousSettingsSet(patch) : app.settings.patch(patch);
      if (patch && (patch.accountSource !== undefined || patch.downloadDir !== undefined)) cache.at = 0;
      app.emit('settings', out);
      return out;
    });

    app.onDispose(() => {
      cache.cookie = '';
    });
  }
});
