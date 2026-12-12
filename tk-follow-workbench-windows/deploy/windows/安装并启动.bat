@echo off
rem Install the workbench as a background service on this Windows host and start it. Re-run after editing .env or pulling new code.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
