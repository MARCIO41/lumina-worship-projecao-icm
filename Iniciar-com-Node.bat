@echo off
REM Alternativa: roda o servidor Node (precisa do Node.js instalado: https://nodejs.org)
cd /d "%~dp0"
start "" http://localhost:3000/
node server.js
pause
