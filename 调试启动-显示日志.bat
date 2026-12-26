@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "NODE=node"
if exist "%~dp0runtime\node.exe" set "NODE=%~dp0runtime\node.exe"
echo 正在以调试模式启动（关闭此窗口即可退出程序）...
"%NODE%" app.mjs
echo.
echo 程序已退出。
pause
