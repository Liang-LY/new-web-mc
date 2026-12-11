@echo off
setlocal
cd /d "%~dp0"
if not exist "node.exe" goto missing
if not exist "bin\server\main.mjs" goto missing
echo.
echo new-web-mc ^(local-only by default^)
echo Open http://127.0.0.1:25555 in your browser after the server starts.
echo If port 25555 is busy, check the URL printed below.
echo Close with Ctrl+C.  This package never starts a Minecraft server.
echo.
"%~dp0node.exe" "%~dp0bin\server\main.mjs"
echo.
echo Backend stopped. Press any key to close this window.
pause >nul
exit /b
:missing
echo Public package is incomplete. Extract the entire ZIP and run START.cmd again.
pause
exit /b 1
