@echo off
REM ==================================================================
REM  Opens everything for the demo (run start-all.bat first):
REM    - the three app UIs           http://localhost:3100 / 3101 / 3102
REM    - the three API docs pages    http://localhost:8101 / 8102 / 8103 /docs
REM    - the three databases:
REM        MySQL (MariaDB :3307)  messenger_db  in MySQL Workbench
REM        MongoDB rs0            booking_db    in a mongosh window
REM        SQLite                 inventory.db  in DB Browser for SQLite (read-only)
REM ==================================================================
setlocal
cd /d "%~dp0"

start "" http://localhost:3100
start "" http://localhost:3101
start "" http://localhost:3102
start "" http://localhost:8101/docs
start "" http://localhost:8102/docs
start "" http://localhost:8103/docs

set WB=C:\Program Files\MySQL\MySQL Workbench 8.0\MySQLWorkbench.exe
if exist "%WB%" (
  start "" "%WB%" -query root@127.0.0.1:3307
) else (
  echo MySQL Workbench not found. Use: mysql -h 127.0.0.1 -P 3307 -u root messenger_db
)

set MSH=%LOCALAPPDATA%\Programs\mongosh\mongosh.exe
if not exist "%MSH%" set MSH=mongosh
start "DB MongoDB - booking_db" "%MSH%" "mongodb://127.0.0.1:27017/booking_db?replicaSet=rs0" --quiet --shell "%~dp0scripts\mongo-overview.js"

set DBB=C:\Program Files\DB Browser for SQLite\DB Browser for SQLite.exe
if exist "%DBB%" (
  start "" "%DBB%" -R "%~dp0inventory\database\inventory.db"
) else (
  echo DB Browser for SQLite not found. Use: python -c "import sqlite3" or any SQLite viewer on inventory\database\inventory.db
)
endlocal
