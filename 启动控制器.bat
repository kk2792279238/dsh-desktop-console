@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未找到 Node.js。请先安装 Node.js 22.12 或更高版本，再重试。
  pause
  exit /b 1
)
node -e "const v=process.versions.node.split('.').map(Number);process.exit(v[0]*100+v[1]>=2212?0:1)"
if errorlevel 1 (
  echo [错误] Node.js 版本过低。Electron 45 需要 Node.js 22.12 或更高版本。
  node -v
  pause
  exit /b 1
)

where npm >nul 2>nul
if errorlevel 1 (
  echo [错误] 未找到 npm，请检查 Node.js 安装是否完整。
  pause
  exit /b 1
)

set "ELECTRON_EXE=%~dp0node_modules\electron\dist\electron.exe"
if not exist "%ELECTRON_EXE%" (
  echo 首次运行，正在安装依赖（需要联网，Electron 运行时约 350MB）...
  call npm install
  if errorlevel 1 (
    echo.
    echo [错误] npm install 失败，请检查网络或在管理员终端中重试。
    pause
    exit /b 1
  )
)
if not exist "%ELECTRON_EXE%" (
  echo.
  echo [错误] 依赖未装好，请在本目录手动执行 npm install 后重试。
  pause
  exit /b 1
)

start "DSH 桌面控制台" "%ELECTRON_EXE%" "%~dp0."
exit /b 0
