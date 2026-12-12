@echo off
rem Test image tagging with the 10 bundled product images against the model set in .env.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0vision-check.ps1" %*
