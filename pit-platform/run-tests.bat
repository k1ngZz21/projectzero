@echo off
REM Runs each application's test suite in its own pytest process (each API is an
REM independent app with its own modules), then the integration suite, which
REM needs the six services running (start-all.bat).
setlocal
cd /d "%~dp0"
set PYTEST=.venv\Scripts\python -m pytest -q -p no:cacheprovider -W ignore
set FAILED=0
echo === Messenger (MySQL, database messenger_test) ===
%PYTEST% messenger\tests || set FAILED=1
echo === Booking (MongoDB, database booking_test) ===
%PYTEST% booking\tests || set FAILED=1
echo === Inventory (SQLite, temporary test file) ===
%PYTEST% inventory\tests || set FAILED=1
echo === Integration (six running services) ===
%PYTEST% tests || set FAILED=1
if %FAILED%==1 (echo SOME TESTS FAILED & exit /b 1)
echo ALL TEST SUITES PASSED
endlocal
