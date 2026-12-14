@echo off
cd /d "%~dp0"
python -m PyInstaller --noconfirm --clean --onefile --windowed --name GenomaMap --add-data "maps;maps" --collect-all playwright --collect-all PIL --collect-binaries PIL --hidden-import PIL._imagingtk --hidden-import PIL.ImageTk the_isle_minimap.py
echo Build done: dist\GenomaMap.exe
pause