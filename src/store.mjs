// 任务队列、设置与历史记录
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  AppError,
  extractLinks,
  buildBaseName,
  humanError,
  formatSpeed,
  atomicWrite,
  moveFile,
} from './util.mjs';
import { downloadFile, downloadCover, extractAudio, remuxVideo, grabFrame } from './audio.mjs';
import { VERSION, APP_ID } from './config.mjs';

export const FORMAT_INFO = {
  mp3: { label: 'MP3', cover: true },
  m4a: { label: 'M4A', cover: true },
  wav: { label: 'WAV', cover: false },
  flac: { label: 'FLAC', cover: true },
  mp4: { label: 'MP4', cover: false, video: true },
};
export const BITRATES = [128, 192, 320];

export function defaultSettings() {
  return {
    outputDir: path.join(os.homedir(), 'Music', '抖音音频'),
    format: 'mp3',
    bitrate: 192,
    embedCover: true,
  };
}

function checkOutputDir(dir) {
  if (typeof dir !== 'string' || !dir.trim()) throw new AppError('USER', '保存位置不能为空');
  const d = dir.trim().replace(/^"|"$/g, '');
  if (!/^[A-Za-z]:[\\/]/.test(d) && !/^\\\\/.test(d)) {
    throw new AppError('USER', '请填写完整的文件夹路径，例如 D:\\音乐\\抖音音频');
  }
  if (/[<>"|?*\u0000-\u001f]/.test(d)) throw new AppError('USER', '路径里包含不允许的字符（< > " | ? *）');
  const resolved = path.resolve(d);
  try {
    fs.mkdirSync(resolved, { recursive: true });
  } catch {
    throw new AppError('USER', '无法创建这个文件夹，请检查磁盘或权限');
  }
  return resolved;
}

/** 并行下载一路或多路媒体流（分轨视频 = 画面流 + 声音流），汇总进度 */
async function downloadTracks(tracks, { headers, signal, onProgress }) {
  const states = tracks.map(() => ({ got: 0, total: 0, speed: 0 }));
  const emit = () => {
    let got = 0;
    let total = 0;
    let speed = 0;
    let allKnown = true;
    for (const st of states) {
      got += st.got;
      speed += st.speed;
      if (st.total > 0) total += st.total;
      else allKnown = false;
    }
    onProgress(got, allKnown ? total : 0, speed);
  };
  await Promise.all(
    tracks.map((t, i) =>
      downloadFile(t.url, t.dest, {
        headers,
        signal,
        onProgress: (got, total, speed) => {
          // 单路下载完成时会带 done 标记，保持最后一次进度不被覆盖成 0
          states[i] = { got: Math.max(got, states[i].got), total: total || states[i].total, speed };
          emit();
        },
      })
    )
  );
}

export class TaskQueue extends EventEmitter {
  constructor({ resolver, ffmpegPath, dataDir, concurrency = 2, log = () => {} }) {
    super();
    this.resolver = resolver;
    this.ffmpegPath = ffmpegPath;
    this.log = log;
    this.concurrency = concurrency;
    this.dataDir = dataDir;
    this.tmpDir = path.join(dataDir, 'tmp');
    this.coversDir = path.join(dataDir, 'covers');
    fs.mkdirSync(this.tmpDir, { recursive: true });
    fs.mkdirSync(this.coversDir, { recursive: true });
    this.settingsFile = path.join(dataDir, 'settings.json');
    this.historyFile = path.join(dataDir, 'history.json');
    this.defaults = defaultSettings();
    this.settings = this._loadSettings();
    this.tasks = [];
    this._active = new Set();
    this._reserved = new Set();
    this._seq = 0;
    this._loadHistory();
  }

  // ---------- 设置 ----------
  _loadSettings() {
    const d = this.defaults;
    try {
      const raw = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'));
      const s = { ...d };
      if (typeof raw.outputDir === 'string' && raw.outputDir.trim()) {
        try {
          s.outputDir = checkOutputDir(raw.outputDir);
        } catch {}
      }
      if (FORMAT_INFO[raw.format]) s.format = raw.format;
      if (BITRATES.includes(Number(raw.bitrate))) s.bitrate = Number(raw.bitrate);
      if (typeof raw.embedCover === 'boolean') s.embedCover = raw.embedCover;
      return s;
    } catch {
      return { ...d };
    }
  }

  updateSettings(patch = {}) {
    const next = { ...this.settings };
    if ('outputDir' in patch) next.outputDir = checkOutputDir(patch.outputDir);
    if ('format' in patch) {
      if (!FORMAT_INFO[patch.format]) throw new AppError('USER', '不支持的输出格式');
      next.format = patch.format;
    }
    if ('bitrate' in patch) {
      const b = Number(patch.bitrate);
      if (!BITRATES.includes(b)) throw new AppError('USER', '不支持的码率');
      next.bitrate = b;
    }
    if ('embedCover' in patch) next.embedCover = !!patch.embedCover;
    this.settings = next;
    try {
      atomicWrite(this.settingsFile, JSON.stringify(next, null, 2));
    } catch (e) {
      this.log('save settings failed: ' + e.message);
    }
    this.emit('change');
    return next;
  }

  // ---------- 历史记录 ----------
  _loadHistory() {
    try {
      const arr = JSON.parse(fs.readFileSync(this.historyFile, 'utf8'));
      if (!Array.isArray(arr)) return;
      const loaded = [];
      for (const h of arr) {
        if (!h || h.status !== 'done' || !h.filePath || !fs.existsSync(h.filePath)) continue;
        const coverPath = path.join(this.coversDir, `${h.id}.jpg`);
        const opt = h.option || {};
        loaded.push({
          id: h.id,
          url: h.url || '',
          kind: h.kind || 'video',
          status: 'done',
          stage: '已完成',
          progress: 100,
          title: h.title || path.basename(h.filePath),
          author: h.author || '',
          duration: h.duration || 0,
          option: {
            format: FORMAT_INFO[opt.format] ? opt.format : 'mp3',
            bitrate: BITRATES.includes(Number(opt.bitrate)) ? Number(opt.bitrate) : 192,
            embedCover: !!opt.embedCover,
          },
          error: null,
          errorCode: '',
          filePath: h.filePath,
          fileName: h.fileName || path.basename(h.filePath),
          fileSize: fs.statSync(h.filePath).size,
          createdAt: h.createdAt || Date.now(),
          finishedAt: h.finishedAt || 0,
          coverFile: fs.existsSync(coverPath) ? coverPath : null,
          coverVersion: 1,
          fromHistory: true,
        });
      }
      this.tasks = loaded.slice(0, 60);
    } catch {}
  }

  _saveHistory() {
    try {
      const entries = this.tasks
        .filter((t) => t.status === 'done' || t.status === 'error')
        .slice(0, 80)
        .map((t) => ({
          id: t.id,
          url: t.url,
          kind: t.kind,
          status: t.status,
          title: t.title,
          author: t.author,
          duration: t.duration,
          option: t.option,
          filePath: t.filePath,
          fileName: t.fileName,
          error: t.status === 'error' ? t.error : undefined,
          createdAt: t.createdAt,
          finishedAt: t.finishedAt || 0,
        }));
      atomicWrite(this.historyFile, JSON.stringify(entries, null, 1));
    } catch (e) {
      this.log('save history failed: ' + e.message);
    }
  }

  // ---------- 快照 ----------
  _publicTask(t) {
    return {
      id: t.id,
      url: t.url,
      kind: t.kind,
      status: t.status,
      stage: t.stage,
      progress: Math.round((Number(t.progress) || 0) * 10) / 10,
      title: t.title || '',
      author: t.author || '',
      duration: t.duration || 0,
      option: t.option,
      error: t.error || '',
      errorCode: t.errorCode || '',
      fileName: t.fileName || '',
      dirName: t.filePath ? path.basename(path.dirname(t.filePath)) : '',
      fileSize: t.fileSize || 0,
      hasCover: !!t.coverFile,
      coverVersion: t.coverVersion || 0,
      totalBytes: t.totalBytes || 0,
      downloadedBytes: t.downloadedBytes || 0,
      speedText: t.speedText || '',
      createdAt: t.createdAt || 0,
      finishedAt: t.finishedAt || 0,
      fromHistory: !!t.fromHistory,
    };
  }

  snapshot() {
    const tasks = this.tasks.map((t) => this._publicTask(t));
    const counts = { total: tasks.length, active: 0, queued: 0, done: 0, error: 0 };
    for (const t of tasks) {
      if (t.status === 'queued') counts.queued++;
      else if (t.status === 'done') counts.done++;
      else if (t.status === 'error') counts.error++;
      else if (t.status !== 'canceled') counts.active++;
    }
    return {
      app: APP_ID,
      version: VERSION,
      tasks,
      settings: this.settings,
      counts,
      concurrency: this.concurrency,
      ffmpegOk: fs.existsSync(this.ffmpegPath),
    };
  }

  get(id) {
    return this.tasks.find((t) => t.id === id) || null;
  }

  _newId() {
    this._seq = (this._seq + 1) % 46656;
    return 't' + Date.now().toString(36) + this._seq.toString(36).padStart(3, '0') + Math.random().toString(36).slice(2, 5);
  }

  // ---------- 增删改 ----------
  addFromText(text, opts = {}) {
    const links = extractLinks(text);
    if (!links.length) throw new AppError('USER', '没有识别到抖音链接，请粘贴视频分享文案或链接');
    if (links.length > 20) throw new AppError('USER', '一次最多添加 20 条链接，请分批添加');
    const format = FORMAT_INFO[opts.format] ? opts.format : this.settings.format;
    const bitrate = BITRATES.includes(Number(opts.bitrate)) ? Number(opts.bitrate) : this.settings.bitrate;
    const embedCover = typeof opts.embedCover === 'boolean' ? opts.embedCover : this.settings.embedCover;
    const now = Date.now();
    const created = links.map((l, i) => ({
      id: this._newId(),
      url: l.url,
      kind: l.kind,
      status: 'queued',
      stage: '排队中',
      progress: 0,
      title: '',
      author: '',
      duration: 0,
      option: { format, bitrate, embedCover },
      error: null,
      errorCode: '',
      filePath: '',
      fileName: '',
      fileSize: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      speedText: '',
      createdAt: now + i,
      finishedAt: 0,
      coverFile: null,
      coverVersion: 0,
      _ac: null,
      _removed: false,
    }));
    this.tasks.unshift(...created);
    this.emit('change');
    this.pump();
    return created;
  }

  cancel(id) {
    const t = this.get(id);
    if (!t) return false;
    if (t.status === 'queued') {
      t.status = 'canceled';
      t.stage = '已取消';
      t.finishedAt = Date.now();
      this.emit('change');
      return true;
    }
    if (this._active.has(t)) {
      try {
        t._ac?.abort();
      } catch {}
      return true;
    }
    return false;
  }

  remove(id) {
    const i = this.tasks.findIndex((t) => t.id === id);
    if (i < 0) return false;
    const t = this.tasks[i];
    t._removed = true;
    try {
      t._ac?.abort();
    } catch {}
    this.tasks.splice(i, 1);
    this._saveHistory();
    this.emit('change');
    return true;
  }

  retry(id) {
    const t = this.get(id);
    if (!t || this._active.has(t)) return false;
    if (!['error', 'canceled'].includes(t.status)) return false;
    Object.assign(t, {
      status: 'queued',
      stage: '排队中',
      progress: 0,
      error: null,
      errorCode: '',
      speedText: '',
      downloadedBytes: 0,
      totalBytes: 0,
      filePath: '',
      fileName: '',
      fileSize: 0,
      finishedAt: 0,
      fromHistory: false,
      _removed: false,
    });
    this.emit('change');
    this.pump();
    return true;
  }

  clearFinished() {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => !['done', 'error', 'canceled'].includes(t.status));
    if (this.tasks.length !== before) {
      this._saveHistory();
      this.emit('change');
    }
    return before - this.tasks.length;
  }

  cancelAll() {
    for (const t of this.tasks) {
      if (this._active.has(t)) {
        t._removed = true;
        try {
          t._ac?.abort();
        } catch {}
      } else if (t.status === 'queued') {
        t.status = 'canceled';
        t.stage = '已取消';
      }
    }
  }

  // ---------- 调度 ----------
  pump() {
    for (;;) {
      if (this._active.size >= this.concurrency) return;
      const next = [...this.tasks].reverse().find((t) => t.status === 'queued' && !this._active.has(t));
      if (!next) return;
      this._active.add(next);
      this._run(next)
        .catch((e) => this.log('run fatal: ' + (e?.stack || e)))
        .finally(() => {
          this._active.delete(next);
          this.pump();
        });
    }
  }

  _ensureOutputDir() {
    const dir = this.settings.outputDir;
    try {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    } catch {
      throw new AppError('USER', `无法写入保存位置：${dir}`);
    }
  }

  _reservePath(dir, base, ext) {
    let n = 1;
    let p = path.join(dir, `${base}.${ext}`);
    while (fs.existsSync(p) || this._reserved.has(p)) {
      n++;
      p = path.join(dir, `${base} (${n}).${ext}`);
    }
    this._reserved.add(p);
    return p;
  }

  async _run(task) {
    const ac = new AbortController();
    task._ac = ac;
    const tmpSrc = path.join(this.tmpDir, `${task.id}.src.mp4`);
    const tmpAud = path.join(this.tmpDir, `${task.id}.aud.mp4`);
    const tmpOut = path.join(this.tmpDir, `${task.id}.out.${task.option.format}`);
    const coverFile = path.join(this.coversDir, `${task.id}.jpg`);
    const fmt = FORMAT_INFO[task.option.format] ? task.option.format : 'mp3';
    const isVideo = !!FORMAT_INFO[fmt].video;
    let reservedPath = null;
    try {
      task.status = 'resolving';
      task.stage = '正在打开视频页面';
      task.progress = 2;
      task.error = null;
      this.emit('change');

      let meta;
      try {
        meta = await this.resolver.capture(task.url, {
          onStage: (s) => {
            if (task.stage !== s) {
              task.stage = s;
              this.emit('change');
            }
          },
          signal: ac.signal,
          need: isVideo ? 'video' : 'audio',
        });
      } catch (e) {
        if (e && e.info) {
          if (e.info.title && !task.title) task.title = e.info.title;
          if (e.info.author && !task.author) task.author = e.info.author;
          if (e.info.awemeId) task.awemeId = e.info.awemeId;
        }
        throw e;
      }
      if (task._removed) throw new AppError('CANCELED');

      task.title = meta.title || task.title || `抖音视频 ${meta.awemeId || ''}`.trim();
      task.author = meta.author || task.author || '';
      task.duration = meta.duration || 0;
      task.awemeId = meta.awemeId || '';
      task.pageUrl = meta.pageUrl || '';
      if (meta.coverUrl) {
        const ok = await downloadCover(meta.coverUrl, coverFile, { signal: ac.signal });
        if (ok) {
          task.coverFile = coverFile;
          task.coverVersion = Date.now();
        }
      }
      this.emit('change');

      // 下载媒体流：多数视频是单文件（音视频合一）；部分视频网页端把画面和声音分开加载，需要分两路下载
      const dash = !!meta.dash;
      const tracks = [];
      if (isVideo) {
        if (meta.videoUrl) tracks.push({ url: meta.videoUrl, dest: tmpSrc });
        if (dash && meta.audioUrl) tracks.push({ url: meta.audioUrl, dest: tmpAud });
        if (!tracks.length) throw new AppError('NO_STREAM');
      } else if (dash) {
        if (!meta.audioUrl) throw new AppError('NO_AUDIO');
        tracks.push({ url: meta.audioUrl, dest: tmpSrc });
      } else {
        if (!meta.videoUrl) throw new AppError('NO_STREAM');
        tracks.push({ url: meta.videoUrl, dest: tmpSrc });
      }
      if (!isVideo && dash) this.log(`task ${task.id}: dash audio track only (${tracks.length} track)`);
      else if (tracks.length > 1) this.log(`task ${task.id}: dash video+audio tracks`);

      task.status = 'downloading';
      task.stage = dash && !isVideo ? '正在下载音频流' : '正在下载视频流';
      task.progress = 4;
      task.downloadedBytes = 0;
      task.totalBytes = 0;
      this.emit('change');
      await downloadTracks(tracks, {
        headers: { Referer: meta.pageUrl || 'https://www.douyin.com/' },
        signal: ac.signal,
        onProgress: (got, total, speed) => {
          task.downloadedBytes = got;
          task.totalBytes = total;
          task.speedText = speed ? formatSpeed(speed) : '';
          task.progress = total > 0 ? 4 + Math.min(1, got / total) * 74 : Math.min(78, task.progress + 0.2);
          this.emit('change');
        },
      });
      if (task._removed) throw new AppError('CANCELED');

      // 转换为音频，或封装视频
      const hasFfmpeg = fs.existsSync(this.ffmpegPath);
      if (!hasFfmpeg && !isVideo) throw new AppError('FFMPEG', '找不到内置 ffmpeg');
      // 没有拿到网页封面时，截取一帧画面作为封面兜底
      if (!task.coverFile && hasFfmpeg) {
        for (const at of [1, 0]) {
          const ok = await grabFrame(this.ffmpegPath, tmpSrc, coverFile, { at });
          if (ok) {
            task.coverFile = coverFile;
            task.coverVersion = Date.now();
            this.emit('change');
            break;
          }
        }
      }
      const outDir = this._ensureOutputDir();
      const base = buildBaseName(task.title, task.awemeId || task.id, isVideo ? '抖音视频' : '抖音音频');
      reservedPath = this._reservePath(outDir, base, fmt);
      task.fileName = path.basename(reservedPath);
      task.status = 'converting';
      task.stage = isVideo ? '正在保存视频' : `正在转换为 ${fmt.toUpperCase()}`;
      task.progress = 80;
      task.speedText = '';
      this.emit('change');

      const onConvertProgress = (p) => {
        task.progress = Math.min(99.5, 80 + p * 0.195);
        this.emit('change');
      };

      if (isVideo) {
        // MP4：不重新编码，只封装并写入标题/作者
        // 分轨视频需要把画面流（tmpSrc）和声音流（tmpAud）合并进同一个 MP4
        const audioInput = dash && fs.existsSync(tmpAud) ? tmpAud : '';
        let remuxed = false;
        if (hasFfmpeg) {
          const attempt = async (transcodeAudio) => {
            try {
              fs.rmSync(tmpOut, { force: true });
            } catch {}
            await remuxVideo({
              ffmpegPath: this.ffmpegPath,
              input: tmpSrc,
              audioInput,
              output: tmpOut,
              title: task.title,
              artist: task.author,
              duration: task.duration,
              signal: ac.signal,
              onProgress: onConvertProgress,
              transcodeAudio,
            });
          };
          try {
            await attempt(false);
            remuxed = true;
          } catch (e) {
            if (task._removed || ac.signal.aborted || e?.code === 'CANCELED') throw new AppError('CANCELED');
            this.log('remux failed: ' + (e?.detail || e?.message) + (e?.diag ? ' | ' + JSON.stringify(e.diag) : ''));
            if (audioInput) {
              // 双路直接拷贝封装失败时，退一步只把声音转成 AAC 再合并（画面仍然不重编码）
              try {
                await attempt(true);
                remuxed = true;
              } catch (e2) {
                if (task._removed || ac.signal.aborted || e2?.code === 'CANCELED') throw new AppError('CANCELED');
                this.log('remux (aac audio) failed: ' + (e2?.detail || e2?.message));
              }
            }
          }
        }
        if (!remuxed) {
          // 最后的兜底：直接保留下载到的原始文件（双路合并失败时这里只有画面，没有声音）
          this.log(`keep original stream (${audioInput ? 'video track only, audio merge failed' : 'single file'})`);
          moveFile(tmpSrc, tmpOut);
        }
      } else {
        const convert = (useCover) =>
          extractAudio({
            ffmpegPath: this.ffmpegPath,
            input: tmpSrc,
            output: tmpOut,
            format: fmt,
            bitrate: task.option.bitrate,
            title: task.title,
            artist: task.author,
            coverFile: useCover ? coverFile : null,
            duration: task.duration,
            signal: ac.signal,
            onProgress: onConvertProgress,
          });
        const wantCover = task.option.embedCover && !!task.coverFile && FORMAT_INFO[fmt].cover;
        try {
          await convert(wantCover);
        } catch (e) {
          if (e?.code === 'FFMPEG' && wantCover && !ac.signal.aborted) {
            this.log('convert with cover failed, retry without cover: ' + e.detail + (e.diag ? ' | ' + JSON.stringify(e.diag) : ''));
            await convert(false);
          } else {
            if (e?.diag) this.log('ffmpeg diag: ' + JSON.stringify(e.diag));
            throw e;
          }
        }
      }
      if (task._removed) throw new AppError('CANCELED');

      moveFile(tmpOut, reservedPath);
      task.filePath = reservedPath;
      task.fileSize = fs.statSync(reservedPath).size;
      task.status = 'done';
      task.stage = '已完成';
      task.progress = 100;
      task.finishedAt = Date.now();
      this.emit('change');
      this._saveHistory();
    } catch (e) {
      const canceled = task._removed || ac.signal.aborted || e?.code === 'CANCELED';
      if (!task._removed) {
        task.status = canceled ? 'canceled' : 'error';
        task.stage = canceled ? '已取消' : '出错了';
        task.error = canceled ? '' : humanError(e);
        task.errorCode = canceled ? '' : e?.code || 'ERROR';
        task.speedText = '';
        if (!canceled) {
          this.log(`task ${task.id} failed: ${e?.code || ''} ${e?.message || e}${e?.detail ? ' | ' + e.detail : ''}`);
          this._saveHistory();
        }
        this.emit('change');
      }
    } finally {
      task._ac = null;
      if (reservedPath) this._reserved.delete(reservedPath);
      for (const f of [tmpSrc, tmpAud, tmpOut]) {
        try {
          fs.rmSync(f, { force: true });
        } catch {}
      }
    }
  }
}
