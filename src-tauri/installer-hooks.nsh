; Klipno NSIS hooks: leave nothing behind on uninstall.
!macro NSIS_HOOK_POSTUNINSTALL
  ; "Launch when Windows starts" entry (written by the app, not the installer).
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Klipno"
  ; Bundled FFmpeg, including copies `pnpm update-app` added outside the installer's file list.
  RMDir /r "$INSTDIR\bin"
!macroend
