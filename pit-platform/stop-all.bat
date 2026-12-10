@echo off
REM Stops only the six service windows opened by start-all.bat (matched by window title).
for %%T in ("API 8101 - Messenger (MySQL)" "API 8102 - Booking (MongoDB)" "API 8103 - Inventory (SQLite)" "WEB 3100 - Messenger" "WEB 3101 - Booking" "WEB 3102 - Inventory") do (
  taskkill /FI "WINDOWTITLE eq %%~T*" /T /F >nul 2>&1
)
echo Stopped the six services.
