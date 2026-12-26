@echo off
cd /d "%~dp0"
echo PDF Viewer ローカルサーバーを起動しています...
start "" http://localhost:8080
python serve.py 8080
pause
