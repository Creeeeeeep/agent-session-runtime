@echo off
rem dsh-self-heal repair launcher.
rem Prefers the Node runtime bundled with DSH, falls back to PATH.
setlocal
set "NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not exist "%NODE%" set "NODE=node"
"%NODE%" "%~dp0tools\repair.mjs" %*
endlocal
