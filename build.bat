@echo off
cd /d "%~dp0"

REM 1) Python backend (API, hotkeys, cookies, state files)
python -m PyInstaller --noconfirm --clean --onefile --windowed --name GenomaMapBackend --icon icon.ico --add-data "maps;maps" --add-data "icon.ico;." --collect-all PIL --collect-binaries PIL the_isle_minimap.py

REM 2) Single portable exe: Electron launcher + overlay + backend
if not exist "electron\node_modules\electron\dist\electron.exe" (
  pushd electron
  call npm install --no-audit --no-fund
  popd
)
pushd electron
call npm install --no-audit --no-fund
call npm run portable
popd

echo.
echo Build done: release-build\GenomaMap-2.0.0-win64.exe
pause
