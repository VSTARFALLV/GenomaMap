@echo off
cd /d "%~dp0"
python -m PyInstaller --noconfirm --clean --onefile --windowed --name GenomaMap --icon icon.ico --add-data "maps;maps" --add-data "icon.ico;." --collect-all playwright --collect-all PIL --collect-binaries PIL --collect-all pyglet --hidden-import PIL._imagingtk --hidden-import PIL.ImageTk --hidden-import gl_launcher the_isle_minimap.py
echo Build done: dist\GenomaMap.exe
pause