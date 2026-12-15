@echo off
cd /d "%~dp0"

REM 1) Electron launcher (UI)
if not exist "electron\node_modules\electron\dist\electron.exe" (
  pushd electron
  call npm install --no-audit --no-fund
  popd
)
pushd electron
call node_modules\.bin\electron-packager.cmd . GenomaMapLauncher --platform=win32 --arch=x64 --out=..\launcher-build --overwrite --icon=..\icon.ico --asar --prune=true
popd

REM 2) Python overlay/HUD
python -m PyInstaller --noconfirm --clean --onefile --windowed --name GenomaMap --icon icon.ico --add-data "maps;maps" --add-data "icon.ico;." --collect-all playwright --collect-all PIL --collect-binaries PIL --collect-all pyglet --hidden-import PIL._imagingtk --hidden-import PIL.ImageTk --hidden-import gl_launcher the_isle_minimap.py

echo.
echo Build done:
echo   dist\GenomaMap.exe
echo   launcher-build\GenomaMapLauncher-win32-x64\
pause
