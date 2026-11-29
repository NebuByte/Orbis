; Orbis's uninstaller also undoes what Orbis sets in Windows: starting with Windows, being the screen
; saver, and keeping Windows' own touch keyboard quiet while Orbis's was on. Settings, the file index and the search engine stay in %LOCALAPPDATA%\Orbis
; (the README says how to remove them).
!macro NSIS_HOOK_PREUNINSTALL
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Orbis"
  ReadRegStr $0 HKCU "Control Panel\Desktop" "SCRNSAVE.EXE"
  StrCmp $0 "$LOCALAPPDATA\Orbis\Orbis.scr" 0 +3
    DeleteRegValue HKCU "Control Panel\Desktop" "SCRNSAVE.EXE"
    WriteRegStr HKCU "Control Panel\Desktop" "ScreenSaveActive" "0"
  Delete "$LOCALAPPDATA\Orbis\Orbis.scr"
  ClearErrors
  ReadRegDWORD $1 HKCU "Software\Orbis" "TouchKeyboardTapInvokeBefore"
  IfErrors orbis_tip_done
  IntCmp $1 0xFFFFFFFF 0 orbis_tip_restore orbis_tip_restore
    DeleteRegValue HKCU "Software\Microsoft\TabletTip\1.7" "TouchKeyboardTapInvoke"
    Goto orbis_tip_kept
  orbis_tip_restore:
    WriteRegDWORD HKCU "Software\Microsoft\TabletTip\1.7" "TouchKeyboardTapInvoke" $1
  orbis_tip_kept:
    DeleteRegValue HKCU "Software\Orbis" "TouchKeyboardTapInvokeBefore"
  orbis_tip_done:
!macroend
