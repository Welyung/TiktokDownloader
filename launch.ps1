# 抖音音视频下载器 · 隐藏窗口启动脚本（由 启动.bat 调用）
$ErrorActionPreference = 'SilentlyContinue'
$appDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function Find-Node {
  # 1) 发行包自带的运行环境（免安装 Node，开箱即用）
  $bundled = Join-Path $appDir 'runtime\node.exe'
  if (Test-Path -LiteralPath $bundled) { return $bundled }
  # 2) PATH 中查找（源码运行模式）
  $cmds = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmds) {
    foreach ($c in $cmds) { if ($c.Source) { return $c.Source } }
  }
  # 3) 常见安装位置
  $cands = @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
    (Join-Path $env:APPDATA 'nvm\current\node.exe')
  )
  foreach ($p in $cands) {
    if ($p -and (Test-Path -LiteralPath $p)) { return $p }
  }
  return $null
}

function Show-Error([string]$msg) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show($msg, '抖音音视频下载器', 'OK', 'Error') | Out-Null
  } catch {}
}

$node = Find-Node
if (-not $node) {
  Show-Error "没有找到运行环境（Node.js 18+）。`n`n如果你下载的是发行压缩包，请先完整解压，确认 runtime\node.exe 存在，再运行「启动.bat」。`n`n如果你是从源码运行，请先到 https://nodejs.org/ 安装 Node.js。"
  exit 1
}

$script = Join-Path $appDir 'app.mjs'
Start-Process -FilePath $node -ArgumentList @("`"$script`"") -WorkingDirectory $appDir -WindowStyle Hidden

# 稍等片刻确认服务已启动，否则提示查看日志
$rt = Join-Path $appDir 'data\runtime.json'
$ok = $false
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 400
  if (Test-Path -LiteralPath $rt) { $ok = $true; break }
}
if (-not $ok) {
  Show-Error "程序启动失败。`n`n请查看日志：$appDir\data\app.log`n或运行「调试启动-显示日志.bat」查看详细报错。"
}
