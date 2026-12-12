@echo off
rem Export a masked diagnostics zip (last 48 hours) to the desktop.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0export-diag.ps1" %*
