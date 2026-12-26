// 打包脚本：生成开箱即用的 Windows 发行包（自带 Node 运行时 + FFmpeg，别人下载解压即可用）
// 用法：node build.mjs
// 可选环境变量：NODE_EXE=<某个 64 位 Windows node.exe 的路径>（默认使用当前构建用的 Node）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const NAME = `抖音音视频下载器-v${VERSION}-win-x64`;

const DIST = path.join(ROOT, 'dist');
const OUT = path.join(DIST, NAME);
const ZIP = path.join(DIST, `${NAME}.zip`);

function log(msg) {
  console.log(msg);
}

function fail(msg) {
  console.error('\n[打包失败] ' + msg);
  process.exit(1);
}

/** 复制文件或整个目录（排除不需要打包的内容） */
function copyItem(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (name === '.DS_Store' || name === 'Thumbs.db') continue;
      copyItem(path.join(src, name), path.join(dest, name));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function fmtMB(bytes) {
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

// ---------- 1. 准备输出目录 ----------
log(`打包 ${NAME} ...`);
fs.mkdirSync(DIST, { recursive: true });
fs.rmSync(OUT, { recursive: true, force: true });
fs.rmSync(ZIP, { force: true });
fs.rmSync(ZIP + '.sha256', { force: true });

// ---------- 2. 复制程序文件 ----------
const TOP_FILES = [
  'app.mjs',
  'launch.ps1',
  '启动.bat',
  '调试启动-显示日志.bat',
  '使用说明.txt',
  'README.md',
];
const TOP_DIRS = ['src', 'public'];

for (const f of TOP_FILES) {
  const src = path.join(ROOT, f);
  if (!fs.existsSync(src)) fail(`缺少文件：${f}`);
  copyItem(src, path.join(OUT, f));
}
for (const d of TOP_DIRS) {
  const src = path.join(ROOT, d);
  if (!fs.existsSync(src)) fail(`缺少目录：${d}`);
  copyItem(src, path.join(OUT, d));
}

const ffmpegSrc = path.join(ROOT, 'vendor', 'ffmpeg', 'ffmpeg.exe');
if (!fs.existsSync(ffmpegSrc)) fail('缺少 vendor/ffmpeg/ffmpeg.exe');
copyItem(ffmpegSrc, path.join(OUT, 'vendor', 'ffmpeg', 'ffmpeg.exe'));

// ---------- 3. 内置 Node 运行时 ----------
const nodeSrc = process.env.NODE_EXE || process.execPath;
if (!fs.existsSync(nodeSrc)) fail(`找不到 Node 可执行文件：${nodeSrc}`);
const ver = spawnSync(nodeSrc, ['-v'], { encoding: 'utf8' });
const nodeVer = (ver.stdout || '').trim();
if (ver.status !== 0 || !/^v\d+\./.test(nodeVer)) fail(`Node 可执行文件不可用：${nodeSrc}`);
const major = Number(nodeVer.slice(1).split('.')[0]);
if (major < 18) fail(`Node 版本过低（${nodeVer}），需要 18 或更高版本`);
copyItem(nodeSrc, path.join(OUT, 'runtime', 'node.exe'));
log(`  · 内置 Node ${nodeVer}`);

// ---------- 4. 打 zip ----------
const distName = path.basename(OUT);
const tarExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
let zipped = false;
if (fs.existsSync(tarExe)) {
  // Windows 10 1803+ 自带的 bsdtar 支持按扩展名生成 zip，速度远快于 Compress-Archive
  const r = spawnSync(tarExe, ['-a', '-c', '-f', ZIP, '-C', DIST, distName], { stdio: 'inherit' });
  zipped = r.status === 0 && fs.existsSync(ZIP);
}
if (!zipped) {
  log('  · 使用 PowerShell Compress-Archive 生成 zip（可能需要一会儿）...');
  const ps = `Compress-Archive -LiteralPath '${OUT.replace(/'/g, "''")}' -DestinationPath '${ZIP.replace(/'/g, "''")}' -Force`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'inherit' });
  zipped = r.status === 0 && fs.existsSync(ZIP);
}
if (!zipped) fail('生成 zip 失败');

// ---------- 5. 校验值 ----------
const hash = createHash('sha256').update(fs.readFileSync(ZIP)).digest('hex');
fs.writeFileSync(`${ZIP}.sha256`, `${hash}  ${path.basename(ZIP)}\n`);

// ---------- 6. 汇总 ----------
function dirSize(dir) {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    total += e.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return total;
}

log('\n打包完成：');
log(`  文件夹：${path.relative(ROOT, OUT)}  （${fmtMB(dirSize(OUT))}）`);
log(`  压缩包：${path.relative(ROOT, ZIP)}  （${fmtMB(fs.statSync(ZIP).size)}）`);
log(`  SHA256：${hash}`);
log('\n把 dist 里的 zip 上传到 GitHub Releases 即可对外发布。');
