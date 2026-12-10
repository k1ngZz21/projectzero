@echo off
REM ==================================================================
REM  Start all six services, each in its own window:
REM    Messenger frontend  http://localhost:3100   MySQL API    :8101
REM    Booking frontend    http://localhost:3101   MongoDB API  :8102
REM    Inventory frontend  http://localhost:3102   SQLite API   :8103
REM  Run setup-all.bat once before the first start.
REM ==================================================================
setlocal
cd /d "%~dp0"
set PY=%~dp0.venv\Scripts\python.exe
if not exist "%PY%" (
  echo Python virtual environment not found. Run setup-all.bat first.
  exit /b 1
)

start "API 8101 - Messenger (MySQL)"   /D "%~dp0messenger\backend" "%PY%" -m uvicorn main:app --host 127.0.0.1 --port 8101
start "API 8102 - Booking (MongoDB)"   /D "%~dp0booking\backend"   "%PY%" -m uvicorn main:app --host 127.0.0.1 --port 8102
start "API 8103 - Inventory (SQLite)"  /D "%~dp0inventory\backend" "%PY%" -m uvicorn main:app --host 127.0.0.1 --port 8103
start "WEB 3100 - Messenger"  /D "%~dp0messenger\frontend" "%PY%" -m http.server 3100 --bind 127.0.0.1
start "WEB 3101 - Booking"    /D "%~dp0booking\frontend"   "%PY%" -m http.server 3101 --bind 127.0.0.1
start "WEB 3102 - Inventory"  /D "%~dp0inventory\frontend" "%PY%" -m http.server 3102 --bind 127.0.0.1

echo Waiting for the services to start...
ping -n 5 127.0.0.1 >nul
"%PY%" scripts\check_services.py
echo.
echo Messenger:  http://localhost:3100
echo Booking:    http://localhost:3101
echo Inventory:  http://localhost:3102
echo Close the six service windows (or run stop-all.bat) to stop everything.
endlocal
