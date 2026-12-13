@echo off
rem ?????? helper.exe (MSVC). ????????? ?? "x64 Native Tools Command Prompt for VS".
cl /nologo /EHsc /O2 /std:c++17 /DUNICODE /D_UNICODE main.cpp /link /OUT:..\bin\wasapi-helper.exe ole32.lib oleaut32.lib uuid.lib propsys.lib mmdevapi.lib advapi32.lib
