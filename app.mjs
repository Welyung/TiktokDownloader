// 抖音音频下载器 · 应用入口
// 启动本地服务，并用 Edge/Chrome 的应用窗口模式展示界面
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import {
  DATA_DIR,
  COVERS_DIR,
  TMP_DIR,
  PUBLIC_DIR,
  FFMPEG,
  BROWSER_PROFILE_DIR,
  UI_PROFILE_DIR,
  RUNTIME_FILE,
  LOG_FILE,
  VERSION,
  APP_ID,
} from './src/config.mjs';
import { findBrowser, VideoResolver } from './src/browser.mjs';
import { TaskQueue } from './src/store.mjs';
import { createServer } from './src/server.mjs';

const argv = new Set(process.argv.slice(2));
const noWindow = argv.has('--no-window') || process.env.DY_NO_WINDOW === '1';
const keepAlive = process.env.DY_KEEPALIVE === '1';

for (const d of [DATA_DIR, COVERS_DIR, TMP_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  if (!noWindow) {
    try {
      console.log(line);
    } catch {}
  }
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 400 * 1024) {
      fs.renameSync(LOG_FILE, LOG_FILE + '.1');
    }
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {}
}

/** 用 Edge/Chrome 的 --app 模式打开一个没有地址栏的独立窗口 */
function openWindow(url) {
  const exe = findBrowser();
  if (exe) {
    try {
      const args = [
        `--app=${url}`,
        `--user-data-dir=${UI_PROFILE_DIR}`,
        '--window-size=1200,880',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-sync',
        '--no-service-autorun',
        '--disable-background-mode',
        '--disable-features=msEdgeFirstRunExperience,msEdgeSidebarV2,msEdgeOnRamp,msEdgeSplashScreen,msEdgeWelcomePage',
      ];
      const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      log('opened app window with ' + exe);
      return true;
    } catch (e) {
      log('openWindow (app mode) failed: ' + e.message);
    }
  }
  try {
    spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    log('opened in default browser');
    return true;
  } catch (e) {
    log('openWindow fallback failed: ' + e.message);
    return false;
  }
}

/** 是否已有实例在运行 */
async function findRunning() {
  try {
    const rt = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
    if (!rt || !rt.port) return null;
    const r = await fetch(`http://127.0.0.1:${rt.port}/api/state`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return null;
    const j = await r.json();
    if (j && j.app === APP_ID) return rt;
  } catch {}
  return null;
}

async function main() {
  const running = await findRunning();
  if (running) {
    log(`already running (pid ${running.pid}, port ${running.port})`);
    if (!noWindow) openWindow(`http://127.0.0.1:${running.port}/`);
    setTimeout(() => process.exit(0), noWindow ? 0 : 600);
    return;
  }

  const resolver = new VideoResolver({ profileDir: BROWSER_PROFILE_DIR, log });
  const queue = new TaskQueue({ resolver, ffmpegPath: FFMPEG, dataDir: DATA_DIR, concurrency: 2, log });

  let srv = null;
  let shuttingDown = false;
  let graceTimer = null;
  let hadClient = false;
  let clientCount = 0;

  function shutdown(reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    log('shutdown: ' + reason);
    clearTimeout(graceTimer);
    try {
      queue.cancelAll();
    } catch {}
    try {
      resolver.kill();
    } catch {}
    try {
      srv?.close();
    } catch {}
    try {
      const rt = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
      if (rt.pid === process.pid) fs.rmSync(RUNTIME_FILE, { force: true });
    } catch {}
    setTimeout(() => process.exit(0), 200);
  }

  srv = createServer({
    publicDir: PUBLIC_DIR,
    queue,
    log,
    onClientsChanged(count) {
      clientCount = count;
      if (count > 0) {
        hadClient = true;
        clearTimeout(graceTimer);
        graceTimer = null;
        return;
      }
      if (!hadClient || keepAlive) return;
      // 界面窗口关闭后，若几秒内没有重新连接就自动退出
      clearTimeout(graceTimer);
      graceTimer = setTimeout(() => {
        if (clientCount === 0) shutdown('界面已关闭');
      }, 3500);
      graceTimer.unref?.();
    },
    onShutdown: (reason) => shutdown(reason),
  });

  const wantPort = Number(process.env.DY_PORT) || 0;
  srv.server.on('error', (e) => {
    log('server error: ' + (e?.stack || e));
    process.exit(1);
  });
  srv.server.listen(wantPort, '127.0.0.1', () => {
    const port = srv.server.address().port;
    const url = `http://127.0.0.1:${port}/`;
    try {
      fs.writeFileSync(
        RUNTIME_FILE,
        JSON.stringify({ pid: process.pid, port, url, version: VERSION, startedAt: Date.now() }, null, 2)
      );
    } catch {}
    log(`listening on ${url} (pid ${process.pid}), ffmpeg=${fs.existsSync(FFMPEG)}`);
    if (noWindow) {
      console.log('APP_URL=' + url);
    } else {
      openWindow(url);
    }
  });

  process.on('uncaughtException', (e) => log('uncaughtException: ' + (e?.stack || e)));
  process.on('unhandledRejection', (e) => log('unhandledRejection: ' + (e?.stack || e)));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((e) => {
  log('fatal: ' + (e?.stack || e));
  process.exit(1);
});
