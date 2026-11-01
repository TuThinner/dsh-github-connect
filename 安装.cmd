@echo off
chcp 65001 > nul
setlocal
rem 双击我 = 把 dsh-github-connect 装进本机 DSH 客户端（幂等，可重复运行）。
rem 想装到别的 profile：命令行里加 --profile "<目录>"。
rem
rem 找 node，顺序：%DSH_HOME%\dsh-runtimes\* 自带的运行时 → PATH 里的 node。
rem 这里刻意不写死任何安装路径，换台机器也能用。
set "NODE="
if defined DSH_HOME (
  for /d %%D in ("%DSH_HOME%\dsh-runtimes\*") do (
    if exist "%%~fD\dependencies\node\bin\node.exe" set "NODE=%%~fD\dependencies\node\bin\node.exe"
  )
)
if not defined NODE (
  where node >nul 2>nul
  if not errorlevel 1 set "NODE=node"
)
if not defined NODE (
  echo 找不到 node：请先设好 DSH_HOME（DSH 安装目录），或把 node 放进 PATH。
  pause
  exit /b 2
)
echo 使用 node: %NODE%
set "NODE_OPTIONS="
"%NODE%" "%~dp0install.mjs" %*
echo.
echo 装完请重启 DSH 客户端：bundle 层在启动时组合，插件页才会出现「GitHub 连接」卡片。
pause
