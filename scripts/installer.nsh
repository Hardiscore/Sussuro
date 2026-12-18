!macro customInit
  ${if} ${isUpdated}
    ; Aguarda brevemente o processo anterior encerrar normalmente e garante o fechamento de toda a árvore de processos antes de desinstalar a versão antiga
    Sleep 700
    nsExec::Exec '"$SYSDIR\taskkill.exe" /F /T /IM "${APP_EXECUTABLE_FILENAME}"'
    Sleep 400
  ${endif}
!macroend

!macro customUnInstall
  nsExec::Exec '"$SYSDIR\taskkill.exe" /F /T /IM "${APP_EXECUTABLE_FILENAME}"'
  Sleep 300
!macroend
