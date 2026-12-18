; Only enabled for the configured Studio Sessions beta installer.
; SHCTX follows the Tauri install mode (current user for this beta).
!define STUDIO_INVITE_KEY "Software\Classes\monolith-studio"
!define STUDIO_INVITE_COMMAND "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""

!macro NSIS_HOOK_POSTINSTALL
  Push $0
  ReadRegStr $0 SHCTX "${STUDIO_INVITE_KEY}\shell\open\command" ""
  ${If} $0 == ""
  ${OrIf} $0 == "${STUDIO_INVITE_COMMAND}"
    WriteRegStr SHCTX "${STUDIO_INVITE_KEY}" "" "URL:MONOLITH Studio Session"
    WriteRegStr SHCTX "${STUDIO_INVITE_KEY}" "URL Protocol" ""
    WriteRegStr SHCTX "${STUDIO_INVITE_KEY}\shell\open\command" "" "${STUDIO_INVITE_COMMAND}"
  ${EndIf}
  Pop $0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  Push $0
  ReadRegStr $0 SHCTX "${STUDIO_INVITE_KEY}\shell\open\command" ""
  ${If} $0 == "${STUDIO_INVITE_COMMAND}"
    DeleteRegKey SHCTX "${STUDIO_INVITE_KEY}"
  ${EndIf}
  Pop $0
!macroend
