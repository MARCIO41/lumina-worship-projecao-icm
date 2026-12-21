On Error Resume Next
Dim objShell, objFSO, strDir, exeFile
Set objShell = CreateObject("WScript.Shell")
Set objFSO = CreateObject("Scripting.FileSystemObject")
strDir = objFSO.GetParentFolderName(WScript.ScriptFullName)
exeFile = strDir & "\Lumina-Worship.exe"
' PowerPoint sempre por cima do telao (ajudante escondido)
If objFSO.FileExists(strDir & "\PowerPoint-Por-Cima.exe") Then
  objShell.Run """" & strDir & "\PowerPoint-Por-Cima.exe"" /silencioso", 0, False
End If
If objFSO.FileExists(exeFile) Then
  objShell.CurrentDirectory = strDir
  objShell.Run """" & exeFile & """", 1, False
Else
  objShell.Run """" & strDir & "\lumina_worship.html""", 1, False
End If
