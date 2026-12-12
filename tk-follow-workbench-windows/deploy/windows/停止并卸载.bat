@echo off
rem Stop the background service and remove auto-start. Data and .env are kept.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1" %*
