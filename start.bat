@echo off
cd /d "%~dp0"

set "PYW=%LOCALAPPDATA%\Python\bin\pythonw.exe"
if exist "%PYW%" (
    start "" "%PYW%" "the_isle_minimap.py"
    exit /b 0
)

set "PY="
where python >nul 2>nul && set "PY=python"
if not defined PY where py >nul 2>nul && set "PY=py -3"
if not defined PY (
    echo Python 3.10+ not found. Install from https://www.python.org/downloads/
    pause
    exit /b 1
)

%PY% "the_isle_minimap.py"
if errorlevel 1 pause