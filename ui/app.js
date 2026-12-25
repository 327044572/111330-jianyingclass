/* 剪映创作课堂下载 · 页面 */
(function () {
  'use strict';

  const { h, $, $$, clear, invoke, on, toast, busy, handleError, formatDuration } = Kit;

  const state = {
    course: null,
    selected: new Set(),
    accounts: null,
    lastDefaultFolder: '',
    loginClosedFor: ''
  };

  // ---------------- 登录状态 ----------------

  async function refreshWhoami() {
    const el = $('#whoami');
    let st = null;
    try {
      st = await invoke('kit:accounts.state');
      state.accounts = st;
    } catch (e) { /* 读不到就按匿名处理 */ }
    const loggedIn = st && ((st.source === 'plugin' && st.login && st.login.loggedIn)
      || (st.source !== 'none' && st.source !== 'plugin'));
    const name = st && st.source === 'plugin' && st.login ? st.login.name : '';
    const acc = st && Array.isArray(st.accounts) ? st.accounts.find((a) => a.id === st.source) : null;
    if (loggedIn) {
      el.className = 'kit-badge ok';
      el.textContent = `剪映已登录${name ? `：${name}` : (acc ? `：${acc.name}` : '')}`;
      el.title = '付费 / 需要购买的内容按这个账号的权限获取';
    } else {
      el.className = 'kit-badge warn';
      el.textContent = '匿名（未登录）';
      el.title = '匿名能解析和下载免费课程；付费课要在下方「账号」里登录';
    }
    renderLoginBanner(loggedIn, st);
    return st;
  }

  function renderLoginBanner(loggedIn, st) {
    const source = (st && st.source) || 'none';
    const show = !loggedIn && source === 'none' && state.loginClosedFor !== source;
    const banner = $('#login-banner');
    if (!show) {
      banner.classList.add('kit-hidden');
      return;
    }
    $('#login-text').textContent = '免费课程不登录也能解析和下载；付费课或需要购买的内容要带剪映账号的登录态。'
      + '可以在下方「账号」里选保持器里已登录的剪映账号，或点右边在插件里登录剪映。';
    banner.classList.remove('kit-hidden');
  }

  function openLogin(button) {
    return busy(button, () => invoke('kit:login.open'));
  }

  // ---------------- 解析 ----------------

  function setStatus(text) {
    $('#parse-status').textContent = text || '';
  }

  function renderErrors(message, code) {
    const box = clear($('#errors'));
    if (!message) return;
    const card = h('div', { class: 'kit-banner danger' },
      h('div', { class: 'kit-grow' },
        h('strong', null, code === 'LOGIN_REQUIRED' ? '这门课要登录后才能取播放凭证' : '解析 / 下载没有成功'),
        h('div', { class: 'login-text' }, message)),
      h('button', { class: 'kit-btn sm ghost', onClick: () => clear(box) }, '关闭'));
    box.append(card);
  }

  async function parse(text) {
    const input = $('#input');
    const value = String(text !== undefined ? text : input.value).trim();
    if (!value) {
      toast('请先粘贴课程链接', 'warn');
      input.focus();
      return;
    }
    setStatus('解析中…');
    const result = await busy($('#btn-parse'), () => invoke('course.parse', { url: value }));
    setStatus('');
    if (!result) return;
    renderErrors('');
    state.course = result;
    state.selected = new Set(result.lessons.filter((l) => l.canPlay !== false).map((l) => l.itemId));
    // 用户改过文件夹名就保留，没改过才跟着课程换
    const folderInput = $('#folder');
    if (!folderInput.value.trim() || folderInput.value.trim() === state.lastDefaultFolder) {
      folderInput.value = result.defaultFolder;
    }
    state.lastDefaultFolder = result.defaultFolder;
    renderCourse();
    setStatus(`解析完成：共 ${result.lessons.length} 节课`);
  }

  // ---------------- 课程卡片 ----------------

  function renderCourse() {
    const box = clear($('#results'));
    const course = state.course;
    $('#parse-empty').classList.toggle('kit-hidden', !!course);
    if (!course) return;

    const countEl = h('span', { class: 'count' });
    const dlBtn = h('button', { class: 'kit-btn primary' }, '下载选中 ', countEl);
    const updateCount = () => {
      countEl.textContent = `(${state.selected.size})`;
      dlBtn.disabled = state.selected.size === 0;
    };
    dlBtn.addEventListener('click', (e) => startDownload(e.currentTarget));
    const setAll = (fn) => {
      state.selected = new Set(course.lessons.filter((l) => l.canPlay !== false && fn(l)).map((l) => l.itemId));
      renderCourse();
    };

    const rows = course.lessons.map((lesson) => {
      const checked = state.selected.has(lesson.itemId);
      const cb = h('input', { type: 'checkbox', 'aria-label': '选择' });
      cb.checked = checked;
      cb.disabled = lesson.canPlay === false;
      cb.addEventListener('change', () => {
        if (cb.checked) state.selected.add(lesson.itemId);
        else state.selected.delete(lesson.itemId);
        updateCount();
      });
      const badges = [];
      if (lesson.paid) badges.push(h('span', { class: 'kit-badge warn' }, '付费'));
      if (lesson.canPlay === false) badges.push(h('span', { class: 'kit-badge danger' }, '暂无权限'));
      const tr = h('tr', { class: lesson.canPlay === false ? 'disabled' : '' },
        h('td', { class: 'col-check' }, cb),
        h('td', { class: 'col-index kit-muted' }, String(lesson.index)),
        h('td', { class: 'col-title' },
          h('div', { class: 'kit-ellipsis item-title', title: lesson.title }, lesson.title)),
        h('td', { class: 'col-badges' }, badges),
        h('td', { class: 'num kit-muted col-duration' }, lesson.duration ? formatDuration(lesson.duration) : ''));
      tr.addEventListener('click', (e) => {
        if (e.target === cb || cb.disabled) return;
        cb.checked = !cb.checked;
        cb.dispatchEvent(new Event('change'));
      });
      return tr;
    });

    const card = h('div', { class: 'kit-card source' },
      h('div', { class: 'kit-card-header source-head' },
        h('div', { class: 'kit-grow source-meta' },
          h('div', { class: 'source-title' },
            h('span', { class: 'kit-badge brand' }, '剪映创作课堂'), ' ',
            `课程 ${course.topicId}`),
          h('div', { class: 'kit-muted source-sub' }, `共 ${course.lessons.length} 节课 · 下载后自动解密成普通 mp4`)),
        h('div', { class: 'kit-row nowrap' },
          h('button', {
            class: 'kit-btn sm ghost',
            onClick: () => busy(null, () => invoke('kit:open.external', { url: course.url }))
          }, '打开课程页'),
          h('button', {
            class: 'kit-btn sm ghost',
            title: '从结果里移除',
            onClick: () => {
              state.course = null;
              state.selected.clear();
              renderCourse();
              setStatus('');
            }
          }, '移除'))),
      h('div', { class: 'kit-card-body source-body' },
        h('div', { class: 'kit-row source-tools' },
          h('button', { class: 'kit-btn sm ghost', onClick: () => setAll(() => true) }, '全选'),
          h('button', { class: 'kit-btn sm ghost', onClick: () => setAll(() => false) }, '全不选'),
          h('button', { class: 'kit-btn sm ghost', onClick: () => setAll((l) => !state.selected.has(l.itemId)) }, '反选'),
          h('span', { class: 'kit-spacer' }),
          dlBtn)),
      h('div', { class: 'kit-card-body flush items-wrap' },
        h('table', { class: 'kit-table items' }, h('tbody', null, rows))));
    updateCount();
    box.append(card);
  }

  async function startDownload(button) {
    const course = state.course;
    if (!course) return;
    const lessons = course.lessons.filter((l) => state.selected.has(l.itemId));
    if (!lessons.length) {
      toast('请先勾选要下载的课时', 'warn');
      return;
    }
    const folder = $('#folder').value.trim();
    const quality = $('#opt-quality').value;
    const r = await busy(button, () => invoke('course.download', {
      topicId: course.topicId,
      folder,
      quality,
      lessons: lessons.map((l) => ({
        itemId: l.itemId, index: l.index, title: l.title, duration: l.duration, cover: l.cover
      }))
    }));
    if (!r) return;
    toast(`已加入 ${r.started} 个下载任务`, 'ok');
    if (state.showView) state.showView('jobs');
    if (state.jobs) state.jobs.refresh().catch(() => {});
  }

  // ---------------- 启动 ----------------

  async function main() {
    await Kit.init();
    Kit.tabs(document, (view) => {
      if (view === 'jobs' && state.jobs) state.jobs.refresh().catch(() => {});
    });
    state.showView = (view) => {
      for (const tab of $$('.kit-tab')) tab.classList.toggle('active', tab.dataset.view === view);
      for (const section of $$('.kit-view')) section.classList.toggle('active', section.id === `view-${view}`);
    };

    state.settingsCtl = await Kit.bindSettings(document);
    on('settings', () => {
      if (state.settingsCtl) {
        const quality = state.settingsCtl.get().quality;
        for (const el of $$('[data-setting="quality"]')) el.value = String(quality);
      }
    });
    on('accounts', () => { refreshWhoami().catch(() => {}); });
    on('parse-progress', (p) => {
      if (p && p.loaded) setStatus(`正在读取课时… 已读到 ${p.loaded} 节`);
    });

    state.jobs = await Kit.mountJobs($('#jobs'), {
      emptyText: '在「下载」页勾选课时并点「下载选中」后，进度会显示在这里。',
      onChange: (c) => {
        const el = $('#job-count');
        el.textContent = c.active ? String(c.active) : '';
        el.classList.toggle('kit-hidden', !c.active);
      }
    });

    await Kit.mountAccountPicker($('#account'));
    await Kit.mountAccountPicker($('#account-settings'));

    $('#btn-parse').addEventListener('click', () => parse());
    $('#input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) parse();
    });
    $('#btn-paste').addEventListener('click', () => busy($('#btn-paste'), async () => {
      const text = String(await invoke('kit:clipboard.read') || '').trim();
      if (!text) {
        toast('剪贴板是空的', 'warn');
        return;
      }
      $('#input').value = text;
      await parse(text);
    }));
    $('#btn-clear').addEventListener('click', () => {
      state.course = null;
      state.selected.clear();
      renderErrors('');
      renderCourse();
      setStatus('');
    });
    $('#whoami').addEventListener('click', () => {
      if (state.showView) state.showView('settings');
      $('#account-settings').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    $('#login-open').addEventListener('click', () => openLogin($('#login-open')));
    $('#login-close').addEventListener('click', () => {
      state.loginClosedFor = (state.accounts && state.accounts.source) || 'none';
      $('#login-banner').classList.add('kit-hidden');
    });
    $('#btn-clear-jobs').addEventListener('click', () => busy(null, () => state.jobs.clearFinished()));
    $('#btn-reset-dir').addEventListener('click', () => busy(null, () => state.settingsCtl.save({ downloadDir: '' })));

    renderCourse();
    await refreshWhoami().catch(() => {});
    window.__appReady = true;
  }

  main().catch(handleError);
})();
