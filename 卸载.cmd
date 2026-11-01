@echo off
chcp 65001 > nul
setlocal
rem 双击我 = 卸载 dsh-github-connect（删除依赖登记、bundle 登记、local-plugins 副本与联接）。
rem 只删本机凭据引用；要撤销 GitHub 侧授权请去 https://github.com/settings/applications
rem
rem 找 node 的方式与 安装.cmd 一致：不写死安装路径。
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
set "NODE_OPTIONS="
"%NODE%" "%~dp0install.mjs" --uninstall %*
echo.
echo 卸载后重启 DSH 客户端生效。
pause
