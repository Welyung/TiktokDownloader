// 本地 HTTP 服务：静态界面 + JSON 接口 + SSE 实时推送
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { AppError, humanError } from './util.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new AppError('USER', '请求内容过大'));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new AppError('USER', '请求格式不正确'));
      }
    });
    req.on('error', () => reject(new AppError('USER', '请求中断')));
  });
}

/**
 * 用资源管理器打开文件夹，或定位并选中某个文件
 * 注意：这里绝对不能传 windowsHide —— Node 会把它标记成 SW_HIDE 启动，
 * 资源管理器进程起来了但窗口是隐藏的（表现为“点了没反应”）。
 * explorer.exe 是 GUI 程序，本来就不会弹控制台窗口。
 */
function openInExplorer(folder, selectFile) {
  try {
    const args = selectFile ? ['/select,', selectFile] : [folder];
    const child = spawn('explorer.exe', args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** 用系统默认程序打开文件 */
function openFile(file) {
  try {
    const safe = String(file).replace(/'/g, "''");
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', `Invoke-Item -LiteralPath '${safe}'`], {
      windowsHide: true,
      stdio: 'ignore',
      detached: true,
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** 弹出系统文件夹选择窗口（PowerShell + WinForms） */
function pickFolder(current) {
  return new Promise((resolve) => {
    const safe = String(current || '')
      .replace(/'/g, "''")
      .replace(/[\r\n]/g, '');
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
      'Add-Type -AssemblyName System.Drawing | Out-Null',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$d.Description = '选择音频保存文件夹'",
      '$d.ShowNewFolderButton = $true',
      `if ('${safe}' -ne '' -and (Test-Path -LiteralPath '${safe}')) { $d.SelectedPath = '${safe}' }`,
      '$f = New-Object System.Windows.Forms.Form',
      '$f.TopMost = $true; $f.ShowInTaskbar = $false; $f.StartPosition = "Manual"; $f.Location = New-Object System.Drawing.Point(-3000, -3000); $f.Size = New-Object System.Drawing.Size(1, 1)',
      '$r = $d.ShowDialog($f)',
      '$f.Dispose()',
      'if ($r -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); [Console]::Out.Write($d.SelectedPath) }',
    ].join('; ');
    let out = '';
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
        windowsHide: true,
      });
    } catch {
      return resolve({ error: '无法打开文件夹选择窗口' });
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => resolve({ error: '无法打开文件夹选择窗口' }));
    child.on('close', () => {
      const p = out.trim();
      resolve(p ? { path: p } : { canceled: true });
    });
  });
}

export function createServer({ publicDir, queue, log = () => {}, onClientsChanged = () => {}, onShutdown = () => {} }) {
  const clients = new Set();
  let timer = null;
  let lastSent = 0;
  let closing = false;

  const payload = () => 'data: ' + JSON.stringify(queue.snapshot()) + '\n\n';

  function broadcast() {
    if (timer || closing) return;
    const wait = Math.max(0, 100 - (Date.now() - lastSent));
    timer = setTimeout(() => {
      timer = null;
      if (closing) return;
      lastSent = Date.now();
      const data = payload();
      for (const res of clients) {
        try {
          res.write(data);
        } catch {}
      }
    }, wait);
    timer.unref?.();
  }
  queue.on('change', broadcast);

  const keepAlive = setInterval(() => {
    for (const res of clients) {
      try {
        res.write(': ping\n\n');
      } catch {}
    }
  }, 20000);
  keepAlive.unref?.();

  function serveStatic(res, p, headOnly) {
    let rel = p === '/' ? '/index.html' : p;
    if (rel.startsWith('/static/')) rel = rel.slice('/static'.length);
    else if (!['/index.html', '/favicon.ico', '/favicon.svg'].includes(rel)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
    if (rel === '/favicon.ico') rel = '/favicon.svg';
    const file = path.resolve(publicDir, '.' + rel);
    if (!file.startsWith(publicDir + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Forbidden');
    }
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
    if (!stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
    });
    if (headOnly) return res.end();
    fs.createReadStream(file).pipe(res);
  }

  async function handleApi(req, res, method, p) {
    // 状态快照
    if (p === '/api/state' && method === 'GET') return sendJson(res, 200, queue.snapshot());

    // SSE
    if (p === '/api/events' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 700\n\n');
      res.write(payload());
      clients.add(res);
      onClientsChanged(clients.size);
      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        clients.delete(res);
        onClientsChanged(clients.size);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
      return;
    }

    // 封面
    if (p.startsWith('/api/cover/') && method === 'GET') {
      const id = p.slice('/api/cover/'.length);
      const t = queue.get(id);
      if (!t || !t.coverFile || !fs.existsSync(t.coverFile)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('no cover');
      }
      const stat = fs.statSync(t.coverFile);
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': stat.size,
        'Cache-Control': 'public, max-age=86400',
      });
      return fs.createReadStream(t.coverFile).pipe(res);
    }

    if (method !== 'POST') return sendJson(res, 405, { error: '不支持的请求方式' });

    const body = await readBody(req);

    if (p === '/api/tasks') {
      const created = queue.addFromText(body.text, {
        format: body.format,
        bitrate: body.bitrate,
        embedCover: body.embedCover,
      });
      return sendJson(res, 200, { ok: true, added: created.length, ids: created.map((t) => t.id) });
    }

    let m = p.match(/^\/api\/tasks\/([a-z0-9]+)\/(cancel|retry|delete)$/);
    if (m) {
      const [, id, action] = m;
      const t = queue.get(id);
      if (!t) return sendJson(res, 404, { error: '任务不存在或已被移除' });
      if (action === 'cancel') queue.cancel(id);
      else if (action === 'retry') queue.retry(id);
      else if (action === 'delete') queue.remove(id);
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/tasks-clear') {
      return sendJson(res, 200, { ok: true, removed: queue.clearFinished() });
    }

    if (p === '/api/settings') {
      const settings = queue.updateSettings(body);
      return sendJson(res, 200, { ok: true, settings });
    }

    if (p === '/api/open') {
      if (body.taskId) {
        const t = queue.get(body.taskId);
        if (!t || !t.filePath || !fs.existsSync(t.filePath)) {
          return sendJson(res, 400, { error: '文件不存在，可能已被移动或删除' });
        }
        const isOpen = body.mode === 'open';
        const ok = isOpen ? openFile(t.filePath) : openInExplorer(null, t.filePath);
        log(`${isOpen ? 'open file' : 'reveal file'}: ${t.filePath} -> ${ok ? 'ok' : 'failed'}`);
        return sendJson(res, ok ? 200 : 500, ok ? { ok: true } : { error: '无法调起资源管理器，请手动打开保存文件夹' });
      }
      const dir = queue.settings.outputDir;
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {}
      const ok = openInExplorer(dir, null);
      log(`open folder: ${dir} -> ${ok ? 'ok' : 'failed'}`);
      return sendJson(res, ok ? 200 : 500, ok ? { ok: true } : { error: '无法调起资源管理器，请手动打开保存文件夹' });
    }

    if (p === '/api/pick-folder') {
      const r = await pickFolder(body.current);
      return sendJson(res, 200, r);
    }

    if (p === '/api/shutdown') {
      sendJson(res, 200, { ok: true });
      setTimeout(() => onShutdown('用户点击退出'), 120);
      return;
    }

    return sendJson(res, 404, { error: '接口不存在' });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      let p;
      try {
        p = decodeURIComponent(u.pathname);
      } catch {
        p = u.pathname;
      }
      const method = req.method || 'GET';
      if (p.startsWith('/api/')) {
        try {
          await handleApi(req, res, method, p);
        } catch (e) {
          if (res.headersSent) {
            try {
              res.end();
            } catch {}
            return;
          }
          const status = e instanceof AppError && e.code === 'USER' ? 400 : 500;
          if (status === 500) log(`api ${p} error: ${e?.stack || e}`);
          sendJson(res, status, { error: humanError(e) });
        }
        return;
      }
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: '不支持的请求方式' });
      serveStatic(res, p, method === 'HEAD');
    } catch (e) {
      try {
        sendJson(res, 500, { error: '服务内部错误' });
      } catch {}
      log('http error: ' + (e?.stack || e));
    }
  });

  return {
    server,
    close() {
      closing = true;
      clearTimeout(timer);
      clearInterval(keepAlive);
      for (const res of clients) {
        try {
          res.end();
        } catch {}
      }
      clients.clear();
      try {
        server.close();
      } catch {}
      try {
        server.closeAllConnections?.();
      } catch {}
    },
  };
}
