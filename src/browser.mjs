// 视频解析引擎：用无头 Edge/Chrome + DevTools 协议打开抖音视频页，读取真实播放地址与元信息
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AppError, sleep } from './util.mjs';

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0';

/** 查找本机可用的 Chromium 内核浏览器 */
export function findBrowser() {
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }
  return null;
}

/** 极简 CDP 客户端（基于 Node 内置 WebSocket） */
class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
        else resolve(msg.result || {});
      } else if (msg.method && this.listeners.has(msg.method)) {
        for (const fn of this.listeners.get(msg.method)) {
          try {
            fn(msg.params || {});
          } catch {}
        }
      }
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error('CDP closed'));
      this.pending.clear();
    });
    this.ws.addEventListener('error', () => {});
  }

  open() {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === 1) return resolve();
      const timer = setTimeout(() => reject(new Error('CDP connect timeout')), 8000);
      this.ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
      this.ws.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error('CDP connect failed'));
        },
        { once: true }
      );
    });
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('CDP closed'));
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  close() {
    this.closed = true;
    try {
      this.ws.close();
    } catch {}
  }
}

// 在页面上下文中执行的探测脚本
const PROBE = String.raw`(() => {
  try {
    const v = document.querySelector('video');
    const meta = (sel) => { const el = document.querySelector(sel); return el ? (el.content || '') : ''; };
    const desc = meta('meta[name="description"]');
    let author = '';
    const am = desc.match(/\s-\s([^-]{1,40}?)于\d{8}发布在抖音/);
    if (am) author = am[1].trim();
    const cover = meta('meta[property="lark:url:video_cover_image_url"]') || meta('meta[property="og:image"]');
    const body = document.body ? (document.body.innerText || '') : '';
    const captcha = !!document.querySelector('#captcha_container, .captcha_verify_container, #captcha-verify-image, .captcha-verify-image') || /\/verify|captcha/i.test(location.pathname + location.hash);
    return JSON.stringify({
      href: String(location.href),
      title: document.title || '',
      desc: desc.slice(0, 300),
      author,
      cover,
      video: v ? { src: String(v.currentSrc || v.src || ''), dur: (typeof v.duration === 'number' && isFinite(v.duration)) ? v.duration : 0, w: v.videoWidth || 0, rs: v.readyState || 0 } : null,
      text: body.slice(0, 500),
      captcha
    });
  } catch (e) {
    return JSON.stringify({ href: '', title: '', text: '', author: '', cover: '', video: null, captcha: false, error: String(e) });
  }
})()`;

// 封面探测：meta 标签 → 播放器背景图 → 页面内封面图
const COVER_PROBE = String.raw`(() => {
  try {
    const meta = (sel) => { const el = document.querySelector(sel); return el ? (el.content || '') : ''; };
    let url = meta('meta[property="lark:url:video_cover_image_url"]') || meta('meta[property="og:image"]');
    if (!url) {
      const els = document.querySelectorAll('div,section,span,a,li');
      for (const el of els) {
        const bg = getComputedStyle(el).backgroundImage;
        if (bg && bg.indexOf('douyinpic.com') >= 0) {
          const m = bg.match(/url\("?([^")]+)"?\)/);
          if (m && /^https?:\/\//.test(m[1])) { url = m[1]; break; }
        }
      }
    }
    if (!url) {
      const imgs = document.querySelectorAll('img');
      for (const im of imgs) {
        const s = im.currentSrc || im.src || '';
        if (/douyinpic\.com/.test(s) && im.naturalWidth >= 200) { url = s; break; }
      }
    }
    return url || '';
  } catch (e) { return ''; }
})()`;

const NOT_FOUND_TEXT = /页面不存在|内容不存在|视频已删除|作品不存在|该作品已失效|已被删除|无法查看|内容已失效|作品已删除/;
// 视频不存在时，抖音会回退到推荐流，标题变成这句通用文案
const GENERIC_TITLE = /^在抖音记录美好生活\d*\s*-\s*抖音$/;

function isHttp(u) {
  return typeof u === 'string' && /^https?:\/\//i.test(u);
}

function buildInfo(p, mediaUrls) {
  const href = p.href || '';
  const m = href.match(/\/(video|note)\/(\d+)/);
  const awemeId = m ? m[2] : '';
  const rawTitle = String(p.title || '');
  let title = rawTitle.replace(/\s*-\s*抖音\s*$/, '').trim();
  if (!title || title === '抖音-记录美好生活' || title === '抖音' || /^在抖音记录美好生活\d*$/.test(title)) title = '';
  if (!title && m) {
    // 从描述里兜底：去掉“作者于...发布在抖音”之后的部分
    const d = String(p.desc || '');
    const cut = d.split(/\s-\s[^-]{1,40}?于\d{8}发布在抖音/)[0];
    title = cut.replace(/\s+/g, ' ').trim().slice(0, 80);
  }
  const pageUrl = m ? `https://www.douyin.com/${m[1]}/${m[2]}` : href.split('?')[0];
  const duration = p.video && p.video.dur > 0 && isFinite(p.video.dur) ? Math.round(p.video.dur * 10) / 10 : 0;
  let coverUrl = isHttp(p.cover) ? p.cover : '';
  return { awemeId, pageUrl, title, author: String(p.author || '').trim(), duration, coverUrl, mediaUrls };
}

// 部分视频（长视频、混剪等）网页端会把画面和声音拆成两路流分别加载：
// 画面流 URL 里带 media-video-…，声音流 URL 里带 media-audio-…
function trackOf(u) {
  if (!u) return '';
  if (/\/media-audio|media-audio-|\.mp3(\?|$)|\.m4a(\?|$)/i.test(u)) return 'audio';
  if (/\/media-video|media-video-/i.test(u)) return 'video';
  return 'muxed';
}

/** 同一类流可能抓到多条（不同清晰度），取码率最高的一条 */
function bestTrack(list, kind) {
  let best = '';
  let bestBr = -1;
  for (const u of list) {
    if (trackOf(u) !== kind) continue;
    let br = -1;
    try {
      const v = Number(new URL(u).searchParams.get('br'));
      if (isFinite(v) && v > 0) br = v;
    } catch {}
    if (br >= bestBr) {
      bestBr = br;
      best = u;
    }
  }
  return best;
}

/**
 * 从页面实际请求过的媒体地址里挑出可下载的流
 * @returns {{dash:boolean, videoUrl:string, audioUrl:string, ready:boolean}|null}
 * dash=true 表示分轨：videoUrl 是画面流，audioUrl 是声音流；dash=false 表示单文件（音视频合一）
 */
function pickSource(p, mediaUrls, need) {
  const direct = isHttp(p?.video?.src) ? p.video.src : '';
  const all = direct && !mediaUrls.includes(direct) ? [...mediaUrls, direct] : mediaUrls;
  const audioOnly = bestTrack(all, 'audio');
  const videoOnly = bestTrack(all, 'video');
  if (audioOnly || videoOnly) {
    const ready = need === 'video' ? !!(audioOnly && videoOnly) : need === 'audio' ? !!audioOnly : !!(audioOnly || videoOnly);
    return { dash: true, videoUrl: videoOnly, audioUrl: audioOnly, ready };
  }
  const single = bestTrack(all, 'muxed');
  if (single) return { dash: false, videoUrl: single, audioUrl: '', ready: true };
  return null;
}

export class VideoResolver {
  constructor({ profileDir, log = () => {} }) {
    this.profileDir = profileDir;
    this.log = log;
    this.proc = null;
    this.port = 0;
    this.active = 0;
    this.idleTimer = null;
    this.starting = null;
  }

  async ensure() {
    if (this.port && this.proc) return;
    if (this.starting) return this.starting;
    this.starting = this._start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async _start() {
    const exe = findBrowser();
    if (!exe) throw new AppError('NO_EDGE');
    fs.mkdirSync(this.profileDir, { recursive: true });
    const portFile = path.join(this.profileDir, 'DevToolsActivePort');
    try {
      fs.rmSync(portFile, { force: true });
    } catch {}

    const args = [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--mute-audio',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-sync',
      '--disable-default-apps',
      '--disable-component-update',
      '--disable-background-networking',
      '--disable-features=Translate,msEdgeFirstRunExperience,msEdgeSidebarV2,msEdgeOnRamp,msEdgeIECompatMode',
      '--autoplay-policy=no-user-gesture-required',
      '--remote-debugging-port=0',
      '--disk-cache-size=1048576',
      '--media-cache-size=1048576',
      `--user-data-dir=${this.profileDir}`,
      '--window-size=1280,900',
      'about:blank',
    ];
    const child = spawn(exe, args, { stdio: 'ignore', windowsHide: true });
    this.proc = child;
    const onGone = () => {
      if (this.proc === child) {
        this.proc = null;
        this.port = 0;
      }
    };
    child.on('exit', onGone);
    child.on('error', onGone);

    let port = 0;
    for (let i = 0; i < 150; i++) {
      if (!this.proc) break;
      try {
        const first = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0];
        if (first && Number(first) > 0) {
          port = Number(first);
          break;
        }
      } catch {}
      await sleep(100);
    }
    if (!port) {
      this.kill();
      throw new AppError('BROWSER', '启动超时');
    }
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (r.ok) {
          this.port = port;
          this.log('browser ready, devtools port ' + port);
          this._scheduleIdle();
          return;
        }
      } catch {}
      await sleep(150);
    }
    this.kill();
    throw new AppError('BROWSER', '调试端口未就绪');
  }

  _scheduleIdle() {
    clearTimeout(this.idleTimer);
    if (this.active > 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.active === 0) {
        this.log('browser idle, closing');
        this.kill();
      }
    }, 90000);
    this.idleTimer.unref?.();
  }

  kill() {
    clearTimeout(this.idleTimer);
    const child = this.proc;
    this.proc = null;
    this.port = 0;
    if (child && child.pid) {
      try {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } catch {
        try {
          child.kill();
        } catch {}
      }
    }
  }

  /**
   * 打开抖音链接并解析视频信息
   * @param {'audio'|'video'|'any'} [opts.need] 需要哪种流：音频任务只要声音流，视频任务要画面+声音
   * @returns {{awemeId, pageUrl, title, author, duration, coverUrl, videoUrl, audioUrl, dash}}
   */
  async capture(url, { onStage = () => {}, signal, need = 'any' } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.ensure();
        return await this._captureOnce(url, { onStage, signal, need });
      } catch (e) {
        if (signal?.aborted || e?.code === 'CANCELED') throw new AppError('CANCELED');
        if ((e?.code === 'BROWSER' || !(e instanceof AppError)) && attempt === 0) {
          this.log('capture retry: ' + (e?.message || e));
          this.kill();
          await sleep(400);
          continue;
        }
        throw e;
      }
    }
    throw new AppError('BROWSER', '重试失败');
  }

  async _evalCover(cdp) {
    try {
      const r = await cdp.send('Runtime.evaluate', { expression: COVER_PROBE, returnByValue: true });
      const v = r?.result?.value;
      if (isHttp(v)) return v;
    } catch {}
    return '';
  }

  async _finishCapture(cdp, p, mediaUrls, pick) {
    const info = buildInfo(p, mediaUrls);
    info.videoUrl = pick.videoUrl || '';
    info.audioUrl = pick.audioUrl || '';
    info.dash = !!pick.dash;
    if (!info.coverUrl) info.coverUrl = await this._evalCover(cdp);
    return info;
  }

  async _captureOnce(url, { onStage, signal, need = 'any' }) {
    clearTimeout(this.idleTimer);
    this.active++;
    let cdp = null;
    let targetId = null;
    const port = this.port;
    try {
      onStage('正在打开视频页面');
      const target = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
      targetId = target.id;
      if (!target.webSocketDebuggerUrl) throw new AppError('BROWSER', '无法创建页面');
      cdp = new CDP(target.webSocketDebuggerUrl);
      await cdp.open();
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Network.enable');
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: UA, acceptLanguage: 'zh-CN,zh;q=0.9' });

      const mediaUrls = [];
      cdp.on('Network.responseReceived', (p) => {
        const r = p.response || {};
        if ((p.type === 'Media' || /^video\//.test(r.mimeType || '')) && isHttp(r.url) && !/uuu_265|\.mp3(\?|$)/i.test(r.url)) {
          if (!mediaUrls.includes(r.url)) mediaUrls.push(r.url);
        }
      });

      await cdp.send('Page.navigate', { url }).catch(() => {});
      onStage('正在解析视频');
      const startedAt = Date.now();
      let last = null;
      let redirected = false;
      let partialSince = 0;

      while (Date.now() - startedAt < 36000) {
        if (signal?.aborted) throw new AppError('CANCELED');
        await sleep(380);
        const elapsed = Date.now() - startedAt;
        let r = null;
        try {
          r = await cdp.send('Runtime.evaluate', { expression: PROBE, returnByValue: true });
        } catch {
          continue; // 页面跳转中，执行上下文可能被销毁
        }
        const raw = r?.result?.value;
        if (typeof raw !== 'string') continue;
        let p;
        try {
          p = JSON.parse(raw);
        } catch {
          continue;
        }
        last = p;
        const href = p.href || '';

        // 有些短链会落到 iesdouyin 分享页，这里直接跳到 www.douyin.com 的视频页
        if (!redirected) {
          const sm = href.match(/iesdouyin\.com\/share\/(video|note)\/(\d+)/);
          if (sm) {
            redirected = true;
            await cdp.send('Page.navigate', { url: `https://www.douyin.com/${sm[1]}/${sm[2]}` }).catch(() => {});
            continue;
          }
        }

        if (p.captcha) {
          onStage('等待人机验证');
          if (elapsed > 8000) throw new AppError('VERIFY');
          continue;
        }

        // 视频不存在：页面回退到推荐流（通用标题持续存在），里面的视频不是用户要的
        const genericTitle = GENERIC_TITLE.test(p.title || '');
        if (genericTitle && elapsed > 6000) throw new AppError('NOT_FOUND');

        // 图文作品：页面里只有配乐（mp3，无画面尺寸）；稍等标题出现，让报错卡片也能显示作品名
        if (/\/note\/\d+/.test(href) && ((p.video && p.video.w === 0) || elapsed > 7000) && (p.title || elapsed > 14000)) {
          const err = new AppError('NOTE');
          err.info = buildInfo(p, mediaUrls);
          throw err;
        }

        // 成功：拿到时长、画面尺寸，并从页面请求里识别出可下载的媒体流
        // 注意：不能直接用 <video>.currentSrc —— 分轨播放时它可能是 blob:、只有画面或只有声音的那一路
        if (p.video && p.video.w > 0 && p.video.dur > 0) {
          const pick = pickSource(p, mediaUrls, need);
          if (pick) {
            if (pick.ready) {
              if (partialSince) this.log(`capture ok (dash=${pick.dash}, waited ${Date.now() - partialSince}ms for tracks)`);
              return await this._finishCapture(cdp, p, mediaUrls, pick);
            }
            // 分轨视频还缺一路流（播放器会先后发起两路请求），再等一会儿；超时就用已拿到的部分
            if (!partialSince) partialSince = Date.now();
            if (Date.now() - partialSince > 10000) {
              this.log(`capture partial (dash=${pick.dash}, video=${!!pick.videoUrl}, audio=${!!pick.audioUrl})`);
              return await this._finishCapture(cdp, p, mediaUrls, pick);
            }
          }
        }

        const isVideoPage = /\/(video|note)\/\d+|modal_id=\d+/.test(href);
        if (elapsed > 6500 && NOT_FOUND_TEXT.test(p.text || '')) throw new AppError('NOT_FOUND');
        // 链接不是单个视频（主页、搜索页、失效短链跳回首页等）
        if (elapsed > 9000 && !isVideoPage) {
          let host = '';
          try {
            host = new URL(href).hostname;
          } catch {}
          if (/^(www|m)\.douyin\.com$|^(www\.)?iesdouyin\.com$/i.test(host)) {
            throw new AppError('NOT_VIDEO');
          }
        }
      }

      // 超时后的兜底判断
      const href = last?.href || '';
      if (last?.captcha) throw new AppError('VERIFY');
      if (/\/note\/\d+/.test(href)) {
        const err = new AppError('NOTE');
        err.info = buildInfo(last, mediaUrls);
        throw err;
      }
      if (/\/(video|slides)\/\d+|[?&]modal_id=\d+/.test(href)) {
        // 页面能播但状态一直不满足（如 <video>.src 是 blob:）：用网络层捕获到的媒体地址
        const pick = last ? pickSource(last, mediaUrls, need) : null;
        if (pick && (pick.videoUrl || pick.audioUrl)) {
          this.log(`capture timeout fallback (dash=${pick.dash}, video=${!!pick.videoUrl}, audio=${!!pick.audioUrl})`);
          return await this._finishCapture(cdp, last, mediaUrls, pick);
        }
        throw new AppError('NO_STREAM');
      }
      if (NOT_FOUND_TEXT.test(last?.text || '')) throw new AppError('NOT_FOUND');
      throw new AppError('TIMEOUT');
    } catch (e) {
      if (e instanceof AppError) throw e;
      if (signal?.aborted) throw new AppError('CANCELED');
      this.log('capture error: ' + (e?.stack || e));
      throw new AppError('BROWSER', String(e?.message || e).slice(0, 120));
    } finally {
      if (cdp) cdp.close();
      if (targetId && port) {
        fetch(`http://127.0.0.1:${port}/json/close/${targetId}`).catch(() => {});
      }
      this.active = Math.max(0, this.active - 1);
      this._scheduleIdle();
    }
  }
}
