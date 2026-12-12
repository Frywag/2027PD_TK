@echo off
rem Opens the TK follow workbench served by the Mac host. Double-click to run.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0open-workbench.ps1" %*
