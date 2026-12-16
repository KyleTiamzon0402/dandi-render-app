; Dandi Render App — NSIS customisation (electron-builder include).
; Uninstall: offer keep-vs-delete for user data, default KEEP.
; Data lives in %LOCALAPPDATA%\Dandi Render App (config, history, jobs,
; Remotion cache, engine). Silent uninstall always keeps data.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    IfSilent keepData
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 \
      "Also delete your Dandi Render App data?$\r$\n$\r$\nThis removes settings, job history, rendered job files and the downloaded Remotion engine cache from:$\r$\n$LOCALAPPDATA\Dandi Render App$\r$\n$\r$\nChoose No to keep everything (recommended if you might reinstall)." \
      IDYES deleteData IDNO keepData
    deleteData:
      RMDir /r "$LOCALAPPDATA\Dandi Render App"
      Goto doneData
    keepData:
    doneData:
  ${endIf}
!macroend

; Single-pass uninstaller (see installer-custom.nsi): the template's
; CHECK_APP_RUNNING calls a non-un. function, which NSIS forbids inside
; the uninstaller. This equivalent check uses only plugins/builtins, so
; it works in both install and uninstall contexts.
!macro customCheckAppRunning
  nsExec::Exec `"$SYSDIR\cmd.exe" /c tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO csv | "$SYSDIR\find.exe" "${APP_EXECUTABLE_FILENAME}"`
  Pop $R0
  ${if} $R0 == 0
    MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK dandiStopProcess
    Quit
    dandiStopProcess:
    DetailPrint `Closing running "${PRODUCT_NAME}"...`
    nsExec::Exec `"$SYSDIR\cmd.exe" /c taskkill /im "${APP_EXECUTABLE_FILENAME}" /fi "USERNAME eq %USERNAME%"`
    Sleep 300
    nsExec::Exec `"$SYSDIR\cmd.exe" /c tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO csv | "$SYSDIR\find.exe" "${APP_EXECUTABLE_FILENAME}"`
    Pop $R0
    ${if} $R0 == 0
      nsExec::Exec `"$SYSDIR\cmd.exe" /c taskkill /f /im "${APP_EXECUTABLE_FILENAME}" /fi "USERNAME eq %USERNAME%"`
      Sleep 300
    ${endIf}
  ${endIf}
!macroend
