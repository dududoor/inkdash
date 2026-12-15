@echo off
chcp 65001 >nul
rem ASCII only on purpose: cmd decodes .bat as GBK, Chinese here would corrupt the
rem powershell command line. All the real logic (and all the Chinese) is in the .ps1.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0easytouch-fix.ps1" %*
