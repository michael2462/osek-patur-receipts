; Receipt App installer additions (electron-builder NSIS, assisted installer).
;  - An optional desktop shortcut: a checkbox page after the folder page (electron-builder has no
;    built-in choice; createDesktopShortcut is false, so its own shortcut code is skipped).
;  - A Start Menu shortcut for the separate demo environment (fictional data, its own data folder).
;  - Business data lives in %APPDATA%\Receipt App and is never touched by install, update or uninstall.

!include nsDialogs.nsh

!ifndef BUILD_UNINSTALLER
  Var DesktopShortcutCheckbox
  Var CreateDesktopShortcut
!endif

!macro customPageAfterChangeDir
  Page custom DesktopShortcutPage DesktopShortcutPageLeave

  Function DesktopShortcutPage
    ${If} ${isUpdated}
      Abort ; an update keeps whatever shortcuts exist
    ${EndIf}
    !insertmacro MUI_HEADER_TEXT "קיצורי דרך" "איפה להציג את האפליקציה"
    nsDialogs::Create 1018
    Pop $0
    ${NSD_CreateLabel} 0 0 100% 24u "קיצור דרך בתפריט התחל נוצר תמיד. אפשר להוסיף גם קיצור דרך בשולחן העבודה."
    Pop $0
    ${NSD_CreateCheckbox} 0 30u 100% 12u "יצירת קיצור דרך בשולחן העבודה"
    Pop $DesktopShortcutCheckbox
    ${NSD_Check} $DesktopShortcutCheckbox
    nsDialogs::Show
  FunctionEnd

  Function DesktopShortcutPageLeave
    ${NSD_GetState} $DesktopShortcutCheckbox $CreateDesktopShortcut
  FunctionEnd
!macroend

!macro customInstall
  ${If} $CreateDesktopShortcut == ${BST_CHECKED}
    CreateShortCut "$DESKTOP\${SHORTCUT_NAME}.lnk" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    WinShell::SetLnkAUMI "$DESKTOP\${SHORTCUT_NAME}.lnk" "${APP_ID}"
  ${EndIf}
  ; The demo environment: same program, separate data folder, clearly marked DEMO inside.
  CreateShortCut "$SMPROGRAMS\${SHORTCUT_NAME} (הדגמה).lnk" "$appExe" "--demo" "$appExe" 0 "" "" "Receipt App demo (fictional data)"
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend

!macro customUnInstall
  ; Shortcuts only. %APPDATA%\Receipt App (database, receipts, backups) is kept.
  ${IfNot} ${isUpdated}
    Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
    Delete "$SMPROGRAMS\${SHORTCUT_NAME} (הדגמה).lnk"
  ${EndIf}
!macroend
