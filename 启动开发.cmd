@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist node_modules (echo 请先运行 npm ci & pause & exit /b 1)
echo Zomio 本地开发模式。请打开 http://localhost:3000
echo 首次访问创建管理员。付费生成默认关闭。
call npm run dev
pause
