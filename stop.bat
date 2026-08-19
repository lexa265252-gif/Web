@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

REM Порт по умолчанию
set "PORT=8765"

REM Читаем PORT из .env, если он там указан
for /f "usebackq tokens=1,* delims==" %%a in (`findstr /b /c:"PORT=" ".env" 2^>nul`) do set "PORT=%%b"

echo ==================================================
echo  Остановка сервера сайта (порт %PORT%)
echo ==================================================

set "FOUND=0"
for /f "tokens=5" %%p in ('netstat -ano ^| findstr "LISTENING" ^| findstr /c:":%PORT% "') do (
    set "FOUND=1"
    taskkill /F /PID %%p >nul 2>&1
    if not errorlevel 1 (
        echo  [OK] Остановлен процесс PID %%p
    ) else (
        echo  [!] Не удалось остановить процесс PID %%p
    )
)

if "%FOUND%"=="0" (
    echo  [i] Сервер на порту %PORT% не запущен - останавливать нечего
)

echo ==================================================
endlocal
pause
