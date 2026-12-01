Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"

!define Product "ConsoleOnPC"
!define AppExe "ConsoleCaptureStudio.exe"
!define UninstallKey "Software\Microsoft\Windows\CurrentVersion\Uninstall\ConsoleCaptureStudio"
!define WebViewKey "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

Name "${Product} ${Version}"
OutFile "${InstallerPath}"
InstallDir "$LOCALAPPDATA\Programs\Console Capture Studio"
RequestExecutionLevel user
AutoCloseWindow true
SetCompressor /SOLID lzma
!ifdef ArtifactSigningDlib
  !ifndef SignToolPath | TimestampUrl | ArtifactSigningMetadata | ArtifactVerifier | ArtifactVerifierShell
    !error "Artifact Signing requires SignTool, a timestamp URL, metadata, and an uninstaller verifier."
  !endif
!endif
!ifdef SignToolPath
  !ifdef ArtifactSigningDlib
    !uninstfinalize '"${SignToolPath}" sign /fd SHA256 /tr "${TimestampUrl}" /td SHA256 /dlib "${ArtifactSigningDlib}" /dmdf "${ArtifactSigningMetadata}" "%1"' = 0
  !else
    !uninstfinalize '"${SignToolPath}" sign /sha1 "${Signer}" /fd SHA256 /tr "${TimestampUrl}" /td SHA256 "%1"' = 0
  !endif
  !uninstfinalize '"${SignToolPath}" verify /pa /tw "%1"' = 0
  !ifdef ArtifactSigningDlib
    !uninstfinalize '"${ArtifactVerifierShell}" -NoProfile -NonInteractive -File "${ArtifactVerifier}" "%1"' = 0
  !endif
!endif

!define MUI_ABORTWARNING
!define MUI_ICON "${AppIcon}"
!define MUI_UNICON "${AppIcon}"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "This installer requires 64-bit Windows."
    Abort
  ${EndIf}
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Console Capture Studio"
  Call WaitForUpdatingApp
FunctionEnd

Function WaitForUpdatingApp
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/UPDATEFROMPID=" $1
  IfErrors done
  IntOp $1 $1 + 0
  IntCmp $1 0 done done
  System::Call 'kernel32::OpenProcess(i 0x00100000, i 0, i r1) p.r2'
  StrCmp $2 0 done
  System::Call 'kernel32::WaitForSingleObject(p r2, i 20000) i.r3'
  System::Call 'kernel32::CloseHandle(p r2)'
  StrCmp $3 0 done
  MessageBox MB_OK|MB_ICONSTOP "Close ConsoleOnPC and open setup again." /SD IDOK
  SetErrorLevel 1
  Abort
  done:
FunctionEnd

Function ReadWebViewVersion
  SetRegView 32
  ReadRegStr $0 HKLM "${WebViewKey}" "pv"
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    ReadRegStr $0 HKCU "${WebViewKey}" "pv"
  ${EndIf}
FunctionEnd

Function .onInstSuccess
  IfSilent done
!ifdef CompactOnline
  Call ReadWebViewVersion
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    SetErrorLevel 1
    MessageBox MB_OK|MB_ICONSTOP "Microsoft Edge WebView2 Runtime is required to open ${Product}. Run setup again to restore it."
    Return
  ${EndIf}
!endif
  ClearErrors
  Exec '"$INSTDIR\${AppExe}"'
  IfErrors 0 done
  MessageBox MB_OK|MB_ICONINFORMATION "${Product} is installed. Open it from the Windows Start menu."
  done:
FunctionEnd

Section "Install"
  Call ReadWebViewVersion
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    Call InstallWebView
  ${EndIf}

  DetailPrint "Installing ${Product}..."
  SetOutPath "$INSTDIR"
  SetOverwrite on
  File /r "${AppPath}\*"
  Delete "$INSTDIR\ConsoleCaptureStudio.pdb"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  ClearErrors
  CreateShortcut "$SMPROGRAMS\${Product}.lnk" "$INSTDIR\${AppExe}" "" "$INSTDIR\${AppExe}" 0
  ${IfNot} ${Errors}
    Delete "$SMPROGRAMS\GTA 6 on PC - PS5 Display.lnk"
    Delete "$SMPROGRAMS\Console Capture Studio.lnk"
  ${EndIf}
  WriteRegStr HKCU "${UninstallKey}" "DisplayName" "${Product}"
  WriteRegStr HKCU "${UninstallKey}" "DisplayVersion" "${Version}"
  WriteRegStr HKCU "${UninstallKey}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UninstallKey}" "DisplayIcon" "$INSTDIR\${AppExe}"
  WriteRegStr HKCU "${UninstallKey}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UninstallKey}" "NoModify" 1
  WriteRegDWORD HKCU "${UninstallKey}" "NoRepair" 1
SectionEnd

Function InstallWebView
!ifdef CompactOnline
  DetailPrint "Downloading the Microsoft Edge WebView2 Runtime. This can take a few minutes."
!else
  DetailPrint "Installing the Microsoft display component..."
!endif
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=WebView2Setup.exe "${WebViewInstaller}"
!ifdef CompactOnline
  retry:
  Call ReadWebViewVersion
  ${If} $0 != ""
  ${AndIf} $0 != "0.0.0.0"
    Return
  ${EndIf}
  ClearErrors
!endif
  ExecWait '"$PLUGINSDIR\WebView2Setup.exe" /silent /install' $1
!ifdef CompactOnline
  ${If} ${Errors}
    StrCpy $1 "setup could not start"
  ${EndIf}
!endif
  Call ReadWebViewVersion
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    DetailPrint "Display component setup returned $1."
!ifdef CompactOnline
    MessageBox MB_RETRYCANCEL|MB_ICONSTOP "Setup couldn't install Microsoft WebView2. Connect this PC to the internet and select Retry. If setup still fails, go to consoleonpc.com/support/ for help." /SD IDCANCEL IDRETRY retry
    SetErrorLevel 1
!else
    SetErrorLevel 1
    MessageBox MB_OK|MB_ICONSTOP "Windows couldn't set up the display component. Restart your PC and open the installer again." /SD IDOK
!endif
    Abort
  ${EndIf}
FunctionEnd

Section "Uninstall"
  Delete "$SMPROGRAMS\${Product}.lnk"
  DeleteRegKey HKCU "${UninstallKey}"
  !include "${UninstallManifest}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
