@echo off
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'codex_mmsp_bridge\\src\\server.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
echo stopped codex_mmsp_bridge
