// 通用工具：链接提取、文件名处理、错误文案、格式化
import fs from 'node:fs';

export class AppError extends Error {
  constructor(code, detail = '') {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'AppError';
    this.code = code;
    this.detail = detail;
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 从任意文本（整段分享文案 / 纯链接 / 多条混合）中提取抖音链接。
 * 返回 [{ url, kind }]，kind: 'short' | 'video' | 'note'
 */
const LINK_RE =
  /(?:(?:https?:\/\/)?(?:v|z)\.douyin\.com\/[A-Za-z0-9_-]+\/?)|(?:(?:https?:\/\/)?(?:www\.|m\.)?douyin\.com\/(?:video|note|slides)\/\d+)|(?:(?:https?:\/\/)?(?:www\.)?iesdouyin\.com\/share\/(?:video|note)\/\d+)|(?:(?:https?:\/\/)?(?:www\.)?douyin\.com\/[^\s"'<>，。！？、；：）】]*?[?&](?:modal_id|vid)=\d+)/gi;

export function extractLinks(text) {
  const out = [];
  const seen = new Set();
  if (typeof text !== 'string' || !text.trim()) return out;

  for (const m of text.matchAll(LINK_RE)) {
    let u = m[0].replace(/[),.;，。；]+$/g, '');
    if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    let key;
    try {
      const p = new URL(u);
      key = p.hostname.toLowerCase() + p.pathname.replace(/\/+$/g, '') + p.search;
    } catch {
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ url: u, kind: classifyUrl(u) });
  }

  // 只粘贴了一串 19 位视频 ID 的情况
  if (!out.length) {
    const m = text.trim().match(/^(\d{19})$/);
    if (m) out.push({ url: `https://www.douyin.com/video/${m[1]}`, kind: 'video' });
  }
  return out;
}

export function classifyUrl(u) {
  if (/(^|\/\/)(v|z)\.douyin\.com\//i.test(u)) return 'short';
  if (/\/note\/\d+/i.test(u) || /iesdouyin\.com\/share\/note\//i.test(u)) return 'note';
  return 'video';
}

/** 把视频标题整理成安全、美观的文件名（不含扩展名） */
export function buildBaseName(title, fallbackId = '', prefix = '抖音音频') {
  let t = String(title || '').replace(/\s*-\s*抖音\s*$/, '');
  const stripped = t.replace(/#[^\s#]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (stripped.length >= 2) t = stripped;
  t = t
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(t)) t = '_' + t;
  const chars = Array.from(t);
  if (chars.length > 46) t = chars.slice(0, 46).join('').trim().replace(/[. ]+$/g, '');
  if (!t) t = `${prefix}_${fallbackId || Date.now().toString(36)}`;
  return t;
}

export function formatBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatSpeed(bytesPerSec) {
  if (!bytesPerSec || !isFinite(bytesPerSec)) return '';
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatDuration(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (x) => String(x).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

const ERROR_TEXT = {
  NOTE: '这是图文作品，不包含视频音频',
  NOT_FOUND: '没有找到这个视频，可能已被删除或链接已失效',
  NOT_VIDEO: '这不像是一条视频链接（可能是主页或合集），请复制单个视频的分享链接',
  TIMEOUT: '页面加载超时，请检查网络后重试',
  VERIFY: '抖音弹出了人机验证，请稍等片刻后重试',
  NO_STREAM: '页面里没有找到可下载的视频流，请重试',
  NO_AUDIO: '这个视频没有可下载的音轨，无法提取音频',
  NO_EDGE: '没有找到 Microsoft Edge 或 Chrome 浏览器，无法解析视频',
  BROWSER: '浏览器引擎启动失败，请重试',
  DOWNLOAD: '视频下载失败，请检查网络后重试',
  FFMPEG: '音频转换失败',
  CANCELED: '已取消',
  USER: '操作失败',
};

const WITH_DETAIL = new Set(['DOWNLOAD', 'FFMPEG', 'BROWSER', 'TIMEOUT']);

export function humanError(e) {
  const code = e?.code || 'ERROR';
  if (code === 'USER') return e?.detail || '操作失败';
  const base = ERROR_TEXT[code] || '处理失败，请重试';
  if (WITH_DETAIL.has(code) && e?.detail) return `${base}（${e.detail}）`;
  return base;
}

/** 原子写入文本文件 */
export function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, data);
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

/** 跨盘移动文件 */
export function moveFile(src, dst) {
  try {
    fs.renameSync(src, dst);
  } catch (e) {
    if (e && e.code === 'EXDEV') {
      fs.copyFileSync(src, dst);
      fs.rmSync(src, { force: true });
    } else {
      throw e;
    }
  }
}
