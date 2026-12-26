/* 抖音音频下载器 · 前端逻辑 */
(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);

  // 与服务端保持一致的链接识别规则（用于即时提示识别数量）
  const LINK_RE =
    /(?:(?:https?:\/\/)?(?:v|z)\.douyin\.com\/[A-Za-z0-9_-]+\/?)|(?:(?:https?:\/\/)?(?:www\.|m\.)?douyin\.com\/(?:video|note|slides)\/\d+)|(?:(?:https?:\/\/)?(?:www\.)?iesdouyin\.com\/share\/(?:video|note)\/\d+)|(?:(?:https?:\/\/)?(?:www\.)?douyin\.com\/[^\s"'<>，。！？、；：）】]*?[?&](?:modal_id|vid)=\d+)/gi;

  const FORMAT_COVER = { mp3: true, m4a: true, wav: false, flac: true, mp4: false };
  const STATUS_TEXT = {
    queued: '排队中',
    resolving: '解析中',
    downloading: '下载中',
    converting: '转换中',
    done: '已完成',
    error: '失败',
    canceled: '已取消',
  };

  const ICONS = {
    note: '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6.5l10-2V16"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>',
    check: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
    play: '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M7.5 5.6v12.8c0 .8.9 1.3 1.6.9l10-6.4c.6-.4.6-1.4 0-1.8l-10-6.4c-.7-.4-1.6.1-1.6.9z"/></svg>',
    folder: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4.2l2 2.2h7.8A1.5 1.5 0 0 1 20 9.7v7.8a1.5 1.5 0 0 1-1.5 1.5h-14A1.5 1.5 0 0 1 3 17.5z"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 0 0-14.6-3.7L4 9M4 4v5h5M4 13a8 8 0 0 0 14.6 3.7L20 15M20 20v-5h-5"/></svg>',
    x: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  };

  const els = {
    input: $('#input'),
    inputBox: $('#inputBox'),
    linkHint: $('#linkHint'),
    btnPaste: $('#btnPaste'),
    btnClear: $('#btnClear'),
    formatSeg: $('#formatSeg'),
    bitrateWrap: $('#bitrateWrap'),
    bitrate: $('#bitrate'),
    coverWrap: $('#coverWrap'),
    embedCover: $('#embedCover'),
    btnSubmit: $('#btnSubmit'),
    btnSubmitText: $('#btnSubmitText'),
    formError: $('#formError'),
    listCount: $('#listCount'),
    btnClearDone: $('#btnClearDone'),
    emptyState: $('#emptyState'),
    taskList: $('#taskList'),
    btnOpenDir: $('#btnOpenDir'),
    btnSettings: $('#btnSettings'),
    statusDot: $('#statusDot'),
    statusText: $('#statusText'),
    outDirText: $('#outDirText'),
    dlg: $('#settingsDialog'),
    setOutDir: $('#setOutDir'),
    setOutDirErr: $('#setOutDirErr'),
    btnBrowse: $('#btnBrowse'),
    btnCloseSettings: $('#btnCloseSettings'),
    btnCancelSettings: $('#btnCancelSettings'),
    btnSaveSettings: $('#btnSaveSettings'),
    btnQuit: $('#btnQuit'),
    aboutVersion: $('#aboutVersion'),
    farewell: $('#farewell'),
    btnFarewellClose: $('#btnFarewellClose'),
    toast: $('#toast'),
  };

  let state = { tasks: [], settings: null, counts: {}, version: '', ffmpegOk: true };
  let currentFormat = 'mp3';
  let currentBitrate = 192;
  let embedCover = true;
  let settingsLoaded = false;
  let submitting = false;
  let connected = false;
  let quitting = false;
  const cards = new Map(); // id -> { el, refs, coverKey }

  // ---------- 小工具 ----------
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
    return `${(n / 1073741824).toFixed(2)} GB`;
  }
  function fmtDur(sec) {
    sec = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    const pad = (x) => String(x).padStart(2, '0');
    return `${pad(m)}:${pad(s)}`;
  }
  function shortUrl(u) {
    return String(u || '')
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .slice(0, 52);
  }
  function optLabel(opt) {
    const f = (opt && opt.format) || 'mp3';
    if (f === 'mp3') return `MP3 · ${opt.bitrate || 192}kbps`;
    if (f === 'm4a') return 'M4A · 原声音质';
    if (f === 'wav') return 'WAV · 无损';
    if (f === 'flac') return 'FLAC · 无损压缩';
    if (f === 'mp4') return 'MP4 · 原画视频';
    return f.toUpperCase();
  }
  function isVideoMode() {
    return currentFormat === 'mp4';
  }
  function submitLabel() {
    return isVideoMode() ? '下载视频' : '提取音频';
  }
  function extractLinks(text) {
    const out = [];
    if (!text) return out;
    for (const m of String(text).matchAll(LINK_RE)) {
      let u = m[0].replace(/[),.;，。；]+$/g, '');
      if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
      out.push(u);
    }
    return out;
  }
  function toast(msg, kind = 'info') {
    els.toast.textContent = msg;
    els.toast.className = 'toast show' + (kind === 'error' ? ' error' : '');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => {
      els.toast.className = 'toast' + (kind === 'error' ? ' error' : '');
    }, 2800);
  }
  async function api(path, body) {
    const opt = { method: 'POST' };
    if (body !== undefined) {
      opt.headers = { 'Content-Type': 'application/json' };
      opt.body = JSON.stringify(body);
    }
    try {
      const res = await fetch(path, opt);
      const j = await res.json().catch(() => ({}));
      if (!res.ok) return { error: j.error || '操作失败，请重试' };
      return j;
    } catch {
      return { error: '无法连接本地服务，请重试' };
    }
  }

  // ---------- 表单 ----------
  function setFormat(fmt) {
    if (!FORMAT_COVER.hasOwnProperty(fmt)) fmt = 'mp3';
    currentFormat = fmt;
    document.querySelectorAll('.seg-item').forEach((b) => {
      const on = b.dataset.format === fmt;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    els.bitrateWrap.hidden = fmt !== 'mp3';
    els.coverWrap.hidden = !FORMAT_COVER[fmt];
    if (!submitting) els.btnSubmitText.textContent = submitLabel();
  }

  function updateHint() {
    const text = els.input.value;
    const n = extractLinks(text).length;
    const hint = els.linkHint;
    if (n > 0) {
      hint.className = 'link-hint on';
      hint.innerHTML = `<i></i><span>已识别 <b>${n}</b> 条链接</span>`;
    } else if (text.trim()) {
      hint.className = 'link-hint miss';
      hint.textContent = '未识别到抖音链接';
    } else {
      hint.className = 'link-hint';
      hint.textContent = '';
    }
    els.btnSubmit.disabled = n === 0 || submitting;
  }

  function showFormError(msg) {
    els.formError.textContent = msg;
    els.formError.hidden = false;
  }
  function hideFormError() {
    els.formError.hidden = true;
  }
  function shakeInput() {
    els.inputBox.classList.remove('shake');
    void els.inputBox.offsetWidth;
    els.inputBox.classList.add('shake');
  }

  async function submit() {
    if (submitting) return;
    const text = els.input.value;
    if (!extractLinks(text).length) {
      showFormError(text.trim() ? '没有识别到抖音链接，请确认复制的是视频分享链接' : '请先粘贴抖音分享链接或分享文案');
      shakeInput();
      els.input.focus();
      return;
    }
    submitting = true;
    els.btnSubmit.disabled = true;
    els.btnSubmitText.textContent = '正在添加…';
    try {
      const r = await api('/api/tasks', {
        text,
        format: currentFormat,
        bitrate: currentBitrate,
        embedCover: !!embedCover,
      });
      if (r.error) {
        showFormError(r.error);
        shakeInput();
        return;
      }
      els.input.value = '';
      hideFormError();
      updateHint();
      toast(`已加入 ${r.added} 个任务，开始${isVideoMode() ? '下载视频' : '提取音频'}`);
      els.input.focus();
    } finally {
      submitting = false;
      els.btnSubmitText.textContent = submitLabel();
      updateHint();
    }
  }

  // ---------- 任务列表 ----------
  function buildCard(t) {
    const node = document.createElement('article');
    node.className = 'task';
    node.dataset.id = t.id;
    node.innerHTML = `
      <div class="thumb"><span class="thumb-ph">${ICONS.note}</span><img alt="" loading="lazy" draggable="false"></div>
      <div class="task-body">
        <div class="task-line"><h4 class="task-title"></h4><span class="badge"></span></div>
        <div class="task-meta"></div>
        <div class="task-error" hidden></div>
        <div class="task-progress" hidden>
          <div class="bar"><i></i></div>
          <div class="pi"><span class="stage"></span><span class="nums"></span></div>
        </div>
        <div class="task-result" hidden>
          ${ICONS.check}<span class="rf"></span><span class="rd"></span>
        </div>
      </div>
      <div class="task-actions">
        <button type="button" class="btn sm primary-soft" data-act="open" title="用默认播放器打开音频">${ICONS.play}<span>打开</span></button>
        <button type="button" class="btn sm ghost" data-act="reveal" title="在文件夹中显示">${ICONS.folder}<span>文件夹</span></button>
        <button type="button" class="btn sm" data-act="retry" title="重新下载">${ICONS.refresh}<span>重试</span></button>
        <button type="button" class="btn sm" data-act="cancel" title="取消这个任务">取消</button>
        <button type="button" class="btn sm icon ghost" data-act="delete" title="从列表中移除" aria-label="从列表中移除">${ICONS.x}</button>
      </div>`;
    const refs = {
      thumb: node.querySelector('.thumb'),
      img: node.querySelector('.thumb img'),
      title: node.querySelector('.task-title'),
      badge: node.querySelector('.badge'),
      meta: node.querySelector('.task-meta'),
      error: node.querySelector('.task-error'),
      progress: node.querySelector('.task-progress'),
      bar: node.querySelector('.bar i'),
      stage: node.querySelector('.stage'),
      nums: node.querySelector('.nums'),
      result: node.querySelector('.task-result'),
      rf: node.querySelector('.rf'),
      rd: node.querySelector('.rd'),
    };
    refs.img.addEventListener('load', () => refs.thumb.classList.add('has-img'));
    refs.img.addEventListener('error', () => refs.thumb.classList.remove('has-img'));
    return { el: node, refs, coverKey: '' };
  }

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function updateCard(c, t) {
    const { el, refs } = c;
    const st = t.status;
    el.dataset.status = st;
    el.classList.toggle('no-retry', st === 'error' && ['NOTE', 'NOT_VIDEO', 'NO_EDGE'].includes(t.errorCode));

    // 封面
    if (t.hasCover) {
      const key = `v${t.coverVersion || 0}`;
      if (c.coverKey !== key) {
        c.coverKey = key;
        refs.img.src = `/api/cover/${encodeURIComponent(t.id)}?${key}`;
      }
    } else {
      c.coverKey = '';
      refs.thumb.classList.remove('has-img');
    }

    // 标题
    const title =
      t.title ||
      (st === 'queued' || st === 'resolving' ? (st === 'queued' ? '等待解析…' : '正在解析视频…') : shortUrl(t.url) || '抖音视频');
    setText(refs.title, title);
    refs.title.title = t.title || t.url || '';

    // 状态徽标（视频保存阶段用「保存中」，避免和音频转换混淆）
    let badgeText = STATUS_TEXT[st] || st;
    if (st === 'converting' && t.option && t.option.format === 'mp4') badgeText = '保存中';
    setText(refs.badge, badgeText);
    refs.badge.className = `badge st-${st}`;

    // 元信息
    const meta = [];
    if (!t.title && t.url && (st === 'queued' || st === 'resolving')) meta.push(shortUrl(t.url));
    if (t.author) meta.push(t.author);
    if (t.duration > 0) meta.push(fmtDur(t.duration));
    meta.push(optLabel(t.option));
    setText(refs.meta, meta.join(' · '));

    // 错误
    const hasError = !!t.error;
    refs.error.hidden = !hasError;
    if (hasError) setText(refs.error, t.error);

    // 进度
    const active = ['resolving', 'downloading', 'converting'].includes(st);
    refs.progress.hidden = !active;
    if (active) {
      const pct = Math.max(0, Math.min(100, Number(t.progress) || 0));
      if (st === 'resolving') {
        refs.bar.style.width = '100%';
        refs.bar.style.opacity = '0.5';
      } else {
        refs.bar.style.opacity = '';
        refs.bar.style.width = `${pct.toFixed(1)}%`;
      }
      setText(refs.stage, t.stage || '');
      let nums;
      if (st === 'resolving') {
        nums = '解析中';
      } else {
        nums = `${Math.round(pct)}%`;
        if (st === 'downloading') {
          if (t.totalBytes > 0) nums += ` · ${fmtBytes(t.downloadedBytes)} / ${fmtBytes(t.totalBytes)}`;
          if (t.speedText) nums += ` · ${t.speedText}`;
        }
      }
      setText(refs.nums, nums);
    }

    // 完成结果
    const done = st === 'done';
    refs.result.hidden = !done;
    if (done) {
      setText(refs.rf, t.fileName || '');
      setText(refs.rd, `· ${fmtBytes(t.fileSize)}${t.dirName ? ' · ' + t.dirName + '/' : ''}`);
      refs.result.title = t.fileName || '';
    }
  }

  function render() {
    const tasks = state.tasks || [];
    const ids = new Set(tasks.map((t) => t.id));

    for (const [id, c] of cards) {
      if (!ids.has(id)) {
        c.el.remove();
        cards.delete(id);
      }
    }

    els.emptyState.hidden = tasks.length > 0;
    els.listCount.hidden = tasks.length === 0;
    setText(els.listCount, String(tasks.length));

    const finished = tasks.filter((t) => ['done', 'error', 'canceled'].includes(t.status)).length;
    els.btnClearDone.hidden = finished === 0;

    tasks.forEach((t, idx) => {
      let c = cards.get(t.id);
      if (!c) {
        c = buildCard(t);
        cards.set(t.id, c);
      }
      updateCard(c, t);
      const at = els.taskList.children[idx];
      if (at !== c.el) els.taskList.insertBefore(c.el, at || null);
    });
  }

  async function handleAction(act, id) {
    const t = (state.tasks || []).find((x) => x.id === id);
    if (!t) return;
    if (act === 'cancel') {
      await api(`/api/tasks/${id}/cancel`);
    } else if (act === 'retry') {
      const r = await api(`/api/tasks/${id}/retry`);
      if (r.error) toast(r.error, 'error');
      else toast('已重新加入队列');
    } else if (act === 'delete') {
      await api(`/api/tasks/${id}/delete`);
    } else if (act === 'open') {
      const r = await api('/api/open', { taskId: id, mode: 'open' });
      if (r.error) toast(r.error, 'error');
    } else if (act === 'reveal') {
      const r = await api('/api/open', { taskId: id });
      if (r.error) toast(r.error, 'error');
    }
  }

  // ---------- 状态与连接 ----------
  function updateStatus() {
    els.statusDot.className = 'ok-dot' + (connected ? '' : ' off');
    if (connected) {
      els.statusText.textContent = state.ffmpegOk === false ? '本地引擎缺少 FFmpeg，音频转换不可用' : '本地引擎已就绪 · 由内置 FFmpeg 处理音视频';
    } else {
      els.statusText.textContent = '正在连接本地引擎…';
    }
    const dir = state.settings ? state.settings.outputDir : '';
    if (els.outDirText.textContent !== (dir ? `保存到 ${dir}` : '')) {
      els.outDirText.textContent = dir ? `保存到 ${dir}` : '';
      els.outDirText.title = dir;
    }
  }

  function applyState(s) {
    if (!s || !Array.isArray(s.tasks)) return;
    state = s;
    if (!settingsLoaded && s.settings) {
      settingsLoaded = true;
      setFormat(s.settings.format || 'mp3');
      currentBitrate = Number(s.settings.bitrate) || 192;
      els.bitrate.value = String(currentBitrate);
      embedCover = s.settings.embedCover !== false;
      els.embedCover.checked = embedCover;
    }
    if (s.version) els.aboutVersion.textContent = s.version;
    render();
    updateStatus();
  }

  function connect() {
    let es;
    try {
      es = new EventSource('/api/events');
    } catch {
      setTimeout(connect, 1500);
      return;
    }
    es.onopen = () => {
      connected = true;
      updateStatus();
    };
    es.onmessage = (e) => {
      connected = true;
      try {
        applyState(JSON.parse(e.data));
      } catch {}
    };
    es.onerror = () => {
      connected = false;
      updateStatus();
      if (quitting) showFarewell();
    };
  }

  function showFarewell() {
    if (!els.farewell.hidden) return;
    els.farewell.hidden = false;
    try {
      window.close();
    } catch {}
  }

  // ---------- 事件绑定 ----------
  function bind() {
    els.input.addEventListener('input', () => {
      hideFormError();
      updateHint();
    });
    els.input.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        if (!els.btnSubmit.disabled) submit();
      }
    });
    els.btnPaste.addEventListener('click', async () => {
      try {
        const t = await navigator.clipboard.readText();
        if (!t || !t.trim()) {
          toast('剪贴板里没有文字');
          els.input.focus();
          return;
        }
        const cur = els.input.value.trim();
        els.input.value = (cur ? cur + '\n' : '') + t.trim();
        hideFormError();
        updateHint();
        els.input.focus();
      } catch {
        els.input.focus();
        toast('请按 Ctrl+V 把链接粘贴到输入框');
      }
    });
    els.btnClear.addEventListener('click', () => {
      els.input.value = '';
      hideFormError();
      updateHint();
      els.input.focus();
    });
    els.btnSubmit.addEventListener('click', submit);

    els.formatSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-item');
      if (!btn) return;
      const fmt = btn.dataset.format;
      if (fmt === currentFormat) return;
      setFormat(fmt);
      api('/api/settings', { format: fmt });
    });
    els.bitrate.addEventListener('change', () => {
      currentBitrate = Number(els.bitrate.value) || 192;
      api('/api/settings', { bitrate: currentBitrate });
    });
    els.embedCover.addEventListener('change', () => {
      embedCover = els.embedCover.checked;
      api('/api/settings', { embedCover });
    });

    els.taskList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const card = btn.closest('.task');
      if (!card) return;
      handleAction(btn.dataset.act, card.dataset.id);
    });

    els.btnClearDone.addEventListener('click', async () => {
      const r = await api('/api/tasks-clear');
      if (r.error) toast(r.error, 'error');
    });

    els.btnOpenDir.addEventListener('click', async () => {
      const r = await api('/api/open', { folder: true });
      if (r.error) toast(r.error, 'error');
    });

    // 设置弹窗
    els.btnSettings.addEventListener('click', () => {
      els.setOutDir.value = (state.settings && state.settings.outputDir) || '';
      els.setOutDirErr.hidden = true;
      if (typeof els.dlg.showModal === 'function') els.dlg.showModal();
      else els.dlg.setAttribute('open', '');
      setTimeout(() => els.setOutDir.focus(), 30);
    });
    const closeDlg = () => {
      if (typeof els.dlg.close === 'function') els.dlg.close();
      else els.dlg.removeAttribute('open');
    };
    els.btnCloseSettings.addEventListener('click', closeDlg);
    els.btnCancelSettings.addEventListener('click', closeDlg);
    els.dlg.addEventListener('click', (e) => {
      if (e.target === els.dlg) closeDlg();
    });
    els.btnBrowse.addEventListener('click', async () => {
      els.btnBrowse.disabled = true;
      const r = await api('/api/pick-folder', { current: els.setOutDir.value.trim() });
      els.btnBrowse.disabled = false;
      if (r.path) {
        els.setOutDir.value = r.path;
        els.setOutDirErr.hidden = true;
      } else if (r.error) {
        toast(r.error, 'error');
      }
    });
    els.btnSaveSettings.addEventListener('click', async () => {
      const v = els.setOutDir.value.trim();
      els.setOutDirErr.hidden = true;
      if (!v) {
        els.setOutDirErr.textContent = '保存位置不能为空';
        els.setOutDirErr.hidden = false;
        return;
      }
      els.btnSaveSettings.disabled = true;
      const r = await api('/api/settings', { outputDir: v });
      els.btnSaveSettings.disabled = false;
      if (r.error) {
        els.setOutDirErr.textContent = r.error;
        els.setOutDirErr.hidden = false;
        return;
      }
      if (r.settings) {
        state.settings = r.settings;
        updateStatus();
      }
      closeDlg();
      toast('保存位置已更新');
    });
    els.btnQuit.addEventListener('click', async () => {
      quitting = true;
      closeDlg();
      await api('/api/shutdown');
      showFarewell();
    });
    els.btnFarewellClose.addEventListener('click', () => {
      try {
        window.close();
      } catch {}
    });
  }

  function init() {
    setFormat('mp3');
    bind();
    updateHint();
    updateStatus();
    connect();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
