@echo off
title RoadDesigner playtest
rem RoadDesigner playtest: serves the ready-built app on http://localhost:8080
rem Uses Windows PowerShell (built into Windows), so nothing needs installing.
rem Keep the window open while you play; close it to stop.
cd /d "%~dp0"
if not exist "%~dp0dist\index.html" (
  echo The dist folder is missing.
  echo Unzip the whole download first ^(right-click the zip, Extract All^),
  echo then double-click play.bat inside the extracted folder.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0serve.ps1"
if not errorlevel 1 exit /b 0
echo.
echo PowerShell could not start the server. Trying Python instead...
python --version >nul 2>nul && (cd /d "%~dp0dist" & start "" http://localhost:8080 & python -m http.server 8080 & exit /b 0)
py -3 --version >nul 2>nul && (cd /d "%~dp0dist" & start "" http://localhost:8080 & py -3 -m http.server 8080 & exit /b 0)
echo Could not start a local web server. Please send a screenshot of this window.
pause
