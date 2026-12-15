@echo off
if "%~1"=="" goto desktop
node "%~dp0bin\issuework.mjs" %*
exit /b %errorlevel%
:desktop
node "%~dp0bin\issuework.mjs" desktop
exit /b %errorlevel%
