@echo off
rem Builds the C++ test apps next to the probe: build-apps.cmd <output folder>
setlocal
set "out=%~f1"
for /f "usebackq delims=" %%i in (`"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe" -latest -property installationPath`) do call "%%i\VC\Auxiliary\Build\vcvars64.bat" || exit /b 1
if not exist "%out%" mkdir "%out%"
pushd "%~dp0apps" || exit /b 1
set flags=/nologo /EHsc /O2 /MT /W3 /WX /utf-8 /std:c++17 /DUNICODE /D_UNICODE /D_CRT_SECURE_NO_WARNINGS
cl %flags% win32.cpp /Fo"%TEMP%\\" /Fe"%out%\win32.exe" /link /SUBSYSTEM:WINDOWS user32.lib gdi32.lib || exit /b 1
cl %flags% mfc.cpp /Fo"%TEMP%\\" /Fe"%out%\mfc.exe" /link /SUBSYSTEM:WINDOWS /ENTRY:wWinMainCRTStartup || exit /b 1
cl %flags% mfc-dialog.cpp /Fo"%TEMP%\\" /Fe"%out%\mfc-dialog.exe" /link /SUBSYSTEM:WINDOWS /ENTRY:wWinMainCRTStartup || exit /b 1
popd
