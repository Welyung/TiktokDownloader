// 下载视频流 / 封面，并用内置 ffmpeg 提取音频或封装视频
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { AppError, formatBytes } from './util.mjs';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0';

/** 下载封面图（失败不影响主流程） */
export async function downloadCover(url, dest, { signal, referer = 'https://www.douyin.com/' } = {}) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: referer, Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' },
      signal,
    });
    if (!res.ok) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 500) return false;
    fs.writeFileSync(dest, buf);
    return true;
  } catch {
    return false;
  }
}

/**
 * 下载视频流到本地文件
 * @param {(received:number,total:number,speed:number,done?:boolean)=>void} onProgress
 */
export async function downloadFile(url, dest, { headers = {}, onProgress = () => {}, signal } = {}) {
  let res;
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: '*/*', Range: 'bytes=0-', ...headers },
      signal,
      redirect: 'follow',
    });
  } catch (e) {
    if (signal?.aborted) throw new AppError('CANCELED');
    throw new AppError('DOWNLOAD', '无法连接视频服务器');
  }
  if (!(res.status === 200 || res.status === 206)) {
    throw new AppError('DOWNLOAD', `服务器返回 ${res.status}`);
  }
  let total = 0;
  const cr = res.headers.get('content-range');
  const cl = res.headers.get('content-length');
  if (cr) {
    const m = cr.match(/\/(\d+)\s*$/);
    if (m) total = Number(m[1]);
  }
  if (!total && cl && res.status === 200) total = Number(cl);
  if (!res.body) throw new AppError('DOWNLOAD', '响应内容为空');

  const fh = await fs.promises.open(dest, 'w');
  let received = 0;
  let speed = 0;
  let lastTick = Date.now();
  let lastBytes = 0;
  let lastEmit = 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal?.aborted) {
        try {
          await reader.cancel();
        } catch {}
        throw new AppError('CANCELED');
      }
      await fh.write(value);
      received += value.length;
      const now = Date.now();
      if (now - lastTick >= 240) {
        const inst = ((received - lastBytes) * 1000) / (now - lastTick);
        speed = speed ? speed * 0.6 + inst * 0.4 : inst;
        lastBytes = received;
        lastTick = now;
        if (now - lastEmit >= 150) {
          lastEmit = now;
          onProgress(received, total, speed);
        }
      }
    }
    onProgress(received, total || received, speed, true);
  } catch (e) {
    if (e instanceof AppError) throw e;
    if (signal?.aborted) throw new AppError('CANCELED');
    throw new AppError('DOWNLOAD', '下载中断');
  } finally {
    await fh.close().catch(() => {});
  }
  if (total && received < total) {
    throw new AppError('DOWNLOAD', `下载不完整（${formatBytes(received)} / ${formatBytes(total)}）`);
  }
  if (!received) throw new AppError('DOWNLOAD', '未收到数据');
  return { received, total: total || received };
}

/** 截取视频画面作为封面（当网页封面拿不到时兜底） */
export function grabFrame(ffmpegPath, input, output, { at = 1 } = {}) {
  return new Promise((resolve) => {
    try {
      const args = [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-ss', String(at), '-i', input,
        '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '3',
        output,
      ];
      const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: 'ignore' });
      child.on('error', () => resolve(false));
      child.on('close', (code) => {
        let ok = false;
        try {
          ok = code === 0 && fs.statSync(output).size > 800;
        } catch {}
        resolve(ok);
      });
    } catch {
      resolve(false);
    }
  });
}

/** 运行 ffmpeg 并汇报进度；解析 -progress 输出，失败时附带诊断信息 */
function runFfmpeg({ ffmpegPath, args, duration = 0, onProgress = () => {}, signal }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      return reject(new AppError('FFMPEG', '无法启动 ffmpeg'));
    }
    let settled = false;
    let stderr = '';
    let buf = '';
    let lastPct = 0;
    const startedAt = Date.now();
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => {
      try {
        child.kill('SIGKILL');
      } catch {}
      finish(new AppError('CANCELED'));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        const m = line.match(/^out_time_(?:us|ms)=(\d+)/);
        if (m) {
          const cur = Number(m[1]) / 1e6;
          let pct;
          if (duration > 0) pct = Math.min(96, (cur / duration) * 100);
          else pct = Math.min(92, 10 + ((Date.now() - startedAt) / 7000) * 80);
          if (pct > lastPct + 1) {
            lastPct = pct;
            try {
              onProgress(pct);
            } catch {}
          }
        } else if (line === 'progress=end') {
          lastPct = 100;
          try {
            onProgress(100);
          } catch {}
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      stderr += d;
      if (stderr.length > 4000) stderr = stderr.slice(-2000);
    });
    child.on('error', (e) => finish(new AppError('FFMPEG', '无法启动 ffmpeg：' + (e?.code || e?.message || ''))));
    child.on('close', (code, sig) => {
      if (settled) return;
      if (code === 0) return finish();
      const lines = stderr.trim().split(/\r?\n/).filter(Boolean);
      const detail = lines.length ? lines[lines.length - 1].replace(/^\[[^\]]+\]\s*/, '').slice(0, 80) : `退出码 ${code}`;
      const err = new AppError('FFMPEG', detail);
      err.diag = { code, sig, ms: Date.now() - startedAt, stderr: stderr.slice(-600), args: args.slice(0, 24).join(' ') };
      finish(err);
    });
  });
}

/**
 * 调用 ffmpeg 提取音频
 * @returns {Promise<void>}
 */
export function extractAudio({
  ffmpegPath,
  input,
  output,
  format = 'mp3',
  bitrate = 192,
  title = '',
  artist = '',
  coverFile = null,
  duration = 0,
  onProgress = () => {},
  signal,
}) {
  const useCover = !!coverFile && ['mp3', 'm4a', 'flac'].includes(format) && fs.existsSync(coverFile);
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats', '-i', input];
  if (useCover) args.push('-i', coverFile);
  args.push('-map', '0:a:0');
  if (useCover) args.push('-map', '1:v:0');

  if (format === 'mp3') {
    args.push('-c:a', 'libmp3lame', '-b:a', `${bitrate}k`, '-id3v2_version', '3');
    if (useCover) args.push('-c:v', 'mjpeg');
  } else if (format === 'm4a') {
    args.push('-c:a', 'copy');
    if (useCover) args.push('-c:v', 'mjpeg');
    args.push('-movflags', '+faststart');
  } else if (format === 'flac') {
    args.push('-c:a', 'flac', '-compression_level', '5');
    if (useCover) args.push('-c:v', 'copy');
  } else if (format === 'wav') {
    args.push('-c:a', 'pcm_s16le');
  } else {
    return Promise.reject(new AppError('FFMPEG', '不支持的音频格式'));
  }
  if (useCover) {
    args.push('-disposition:v', 'attached_pic', '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)');
  }
  if (title) args.push('-metadata', `title=${title}`);
  if (artist) args.push('-metadata', `artist=${artist}`);
  args.push('-f', format === 'm4a' ? 'ipod' : format, output);
  return runFfmpeg({ ffmpegPath, args, duration, onProgress, signal });
}

/**
 * 封装视频为 MP4：不重新编码，保留原画质与音轨，写入标题/作者标签并启用 faststart
 * 分轨视频（画面流、声音流分开）传入 audioInput，会把声音流合并进同一个 MP4
 * @returns {Promise<void>}
 */
export function remuxVideo({
  ffmpegPath,
  input,
  audioInput = '',
  output,
  title = '',
  artist = '',
  duration = 0,
  onProgress = () => {},
  signal,
  transcodeAudio = false,
}) {
  const args = [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-progress', 'pipe:1', '-nostats',
    '-i', input,
  ];
  if (audioInput) args.push('-i', audioInput);
  args.push('-map', '0:v:0', '-map', audioInput ? '1:a:0?' : '0:a:0?');
  if (audioInput && transcodeAudio) args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k');
  else args.push('-c', 'copy');
  args.push('-movflags', '+faststart');
  if (title) args.push('-metadata', `title=${title}`);
  if (artist) args.push('-metadata', `artist=${artist}`);
  args.push('-f', 'mp4', output);
  return runFfmpeg({ ffmpegPath, args, duration, onProgress, signal });
}
