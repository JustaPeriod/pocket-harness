@echo off
setlocal DisableDelayedExpansion
set "NODE_EXE="
set "REST=%PATH:"=%"
:find_node
if not defined REST goto :done_node
set "DIR="
set "NEXT="
for /f "tokens=1* delims=;" %%A in ("%REST%") do (
  set "DIR=%%A"
  set "NEXT=%%B"
)
set "REST=%NEXT%"
if not defined DIR goto :done_node
set "P1=%DIR:~1,2%"
set "P0=%DIR:~0,2%"
if "%P1%"==":\" goto :check_node
if "%P1%"==":/" goto :check_node
if "%P0%"=="\\" goto :check_node
if "%P0%"=="//" goto :check_node
if "%P0%"=="/\" goto :check_node
if "%P0%"=="\/" goto :check_node
goto :find_node
:check_node
if not exist "%DIR%\node.exe" goto :find_node
set "ATTR="
for %%F in ("%DIR%\node.exe") do set "ATTR=%%~aF"
if not defined ATTR goto :find_node
if /i "%ATTR:~0,1%"=="d" goto :find_node
for %%F in ("%DIR%\node.exe") do set "NODE_EXE=%%~fF"
:done_node
if not defined NODE_EXE (echo Node.js was not found on PATH. 1>&2 & exit /b 1)
"%NODE_EXE%" "%~dp0dist\cli.js" config %*
