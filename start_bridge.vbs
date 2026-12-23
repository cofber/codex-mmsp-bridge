' Start codex_mmsp_bridge hidden (requires node.exe on PATH)
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
sh.Run "node.exe """ & dir & "\src\server.mjs""", 0, False
