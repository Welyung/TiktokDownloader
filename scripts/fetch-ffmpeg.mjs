// 准备内置 FFmpeg：下载并解压到 vendor/ffmpeg/ffmpeg.exe（Windows x64）
// 来源：PyPI 上的 imageio-ffmpeg 预编译包（内含 ffmpeg essentials 构建，带 libmp3lame / flac / aac / x264）
// 用法：node scripts/fetch-ffmpeg.mjs [--force]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = path.join(ROOT, 'vendor', 'ffmpeg', 'ffmpeg.exe');
const force = process.argv.includes('--force');
const UA = { 'User-Agent': 'douyin-downloader-build' };

if (process.platform !== 'win32') {
  console.error('此脚本用于准备 Windows 版 FFmpeg');
  process.exit(1);
}
if (!force && fs.existsSync(TARGET) && fs.statSync(TARGET).size > 5 * 1024 * 1024) {
  console.log(`已存在 ${path.relative(ROOT, TARGET)}，跳过下载（如需重新下载加 --force）`);
  process.exit(0);
}

/** 探测各下载源速度（各拉 128KB），按速度从快到慢排序 */
async function rankMirrors(url) {
  const list = [url];
  const map = [
    ['https://files.pythonhosted.org/packages/', 'https://mirrors.aliyun.com/pypi/packages/'],
    ['https://files.pythonhosted.org/packages/', 'https://pypi.tuna.tsinghua.edu.cn/packages/'],
  ];
  for (const [from, to] of map) {
    if (url.startsWith(from)) list.push(to + url.slice(from.length));
  }
  const probes = await Promise.allSettled(
    list.map(async (u) => {
      const t0 = Date.now();
      const r = await fetch(u, {
        headers: { ...UA, Range: 'bytes=0-131071' },
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const n = (await r.arrayBuffer()).byteLength;
      return { u, speed: n / Math.max(1, Date.now() - t0) };
    })
  );
  const ok = probes
    .map((p, i) => (p.status === 'fulfilled' ? p.value : { u: list[i], speed: -1 }))
    .sort((a, b) => b.speed - a.speed);
  return ok.map((x) => x.u);
}

async function download(url, dest) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(10 * 60 * 1000) });
  if (!res.ok || !res.body) throw new Error('下载失败 HTTP ' + res.status);
  const total = Number(res.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(dest);
  let got = 0;
  let lastPrint = 0;
  for await (const chunk of res.body) {
    got += chunk.length;
    if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
    const now = Date.now();
    if (now - lastPrint > 3000) {
      lastPrint = now;
      const pct = total ? ` ${((got / total) * 100).toFixed(0)}%` : '';
      console.log(`  已下载 ${(got / 1048576).toFixed(1)} MB${pct}`);
    }
  }
  await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));
  return got;
}

async function main() {
  console.log('查询 imageio-ffmpeg 最新版本 ...');
  const metaRes = await fetch('https://pypi.org/pypi/imageio-ffmpeg/json', { headers: UA });
  if (!metaRes.ok) throw new Error('查询 PyPI 失败 HTTP ' + metaRes.status);
  const meta = await metaRes.json();
  const wheel = (meta.urls || []).find((f) => f.filename.includes('win_amd64') && f.filename.endsWith('.whl'));
  if (!wheel) throw new Error('没有找到 Windows 平台的 wheel');

  console.log('探测下载源 ...');
  const mirrors = await rankMirrors(wheel.url);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-wheel-'));
  try {
    const whl = path.join(tmp, 'ffmpeg.whl');
    let downloaded = 0;
    for (const url of mirrors) {
      const host = new URL(url).host;
      try {
        const t0 = Date.now();
        console.log(`从 ${host} 下载 ${wheel.filename}（${(wheel.size / 1048576).toFixed(1)} MB）...`);
        const got = await download(url, whl);
        if (wheel.size && got !== wheel.size) throw new Error(`大小不符（${got}/${wheel.size}）`);
        console.log(`  完成，用时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
        downloaded = got;
        break;
      } catch (e) {
        console.warn(`  失败：${e?.message || e}`);
      }
    }
    if (!downloaded) throw new Error('所有下载源都失败了，请检查网络后重试');

    const extract = path.join(tmp, 'x');
    fs.mkdirSync(extract);
    // wheel 就是 zip，用 Windows 自带的 bsdtar 解压
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    const r = spawnSync(tar, ['-xf', whl, '-C', extract], { stdio: 'inherit' });
    if (r.status !== 0) throw new Error('解压 wheel 失败');

    const found = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/ffmpeg.*\.exe$/i.test(e.name)) found.push(p);
      }
    };
    walk(extract);
    if (!found.length) throw new Error('wheel 里没有找到 ffmpeg.exe');
    const pick = found.find((p) => /x86_64|win64/i.test(p)) || found[0];

    fs.mkdirSync(path.dirname(TARGET), { recursive: true });
    fs.copyFileSync(pick, TARGET);
    console.log(`已保存 ${path.relative(ROOT, TARGET)}（${(fs.statSync(TARGET).size / 1048576).toFixed(1)} MB）`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const v = spawnSync(TARGET, ['-version'], { encoding: 'utf8' });
  console.log((v.stdout || '').split('\n')[0]);
}

main().catch((e) => {
  console.error('准备 FFmpeg 失败：' + (e?.message || e));
  process.exit(1);
});
