@echo off
setlocal
rem Find a supported local Node runtime for the Windows connector installer.
for %%N in (node.exe) do set "WB_FOUND=%%~$PATH:N"
call :try "%WB_FOUND%" %*
if defined WB_RAN exit /b %WB_CODE%
call :try "%ProgramFiles%\nodejs\node.exe" %*
if defined WB_RAN exit /b %WB_CODE%
call :try "%LOCALAPPDATA%\Programs\nodejs\node.exe" %*
if defined WB_RAN exit /b %WB_CODE%
echo Node 18 or later is required. Install it from https://nodejs.org and try again. 1>&2
exit /b 1

:try
if "%~1"=="" exit /b
if not exist "%~1" exit /b
"%~1" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 18 ? 0 : 1)" 2>nul || exit /b
set "WB_RAN=1"
"%~1" "%~dp0setup.cjs" %2 %3 %4 %5 %6 %7 %8 %9
set "WB_CODE=%ERRORLEVEL%"
exit /b
