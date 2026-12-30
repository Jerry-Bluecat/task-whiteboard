@echo off
call "%~dp0scripts\install.cmd" install
set "WB_CODE=%ERRORLEVEL%"
echo.
pause
exit /b %WB_CODE%
