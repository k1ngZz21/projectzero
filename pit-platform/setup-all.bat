@echo off
REM One-time setup: Python environment, packages and the three databases.
REM Needs: Python 3.11+, MySQL/MariaDB running, MongoDB running as a replica set.
REM MySQL admin login defaults to root with an empty password on port 3307.
REM Override first if needed, e.g.:  set MYSQL_ADMIN_PASSWORD=secret & set MESSENGER_MYSQL_PORT=3306
setlocal
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe (
  python -m venv .venv || exit /b 1
)
.venv\Scripts\python -m pip install --disable-pip-version-check -q -r requirements.txt || exit /b 1
echo.
echo [1/3] MySQL  - Messenger
.venv\Scripts\python messenger\database\setup_db.py || exit /b 1
echo [2/3] MongoDB - Booking
.venv\Scripts\python booking\database\setup_db.py || exit /b 1
echo [3/3] SQLite - Inventory
.venv\Scripts\python inventory\database\setup_db.py || exit /b 1
echo.
echo Setup complete. Run start-all.bat
endlocal
