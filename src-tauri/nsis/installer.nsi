Unicode true
ManifestDPIAware true
; Add in `dpiAwareness` `PerMonitorV2` to manifest for Windows 10 1607+ (note this should not affect lower versions since they should be able to ignore this and pick up `dpiAware` `true` set by `ManifestDPIAware true`)
; Currently undocumented on NSIS's website but is in the Docs folder of source tree, see
; https://github.com/kichik/nsis/blob/5fc0b87b819a9eec006df4967d08e522ddd651c9/Docs/src/attributes.but#L286-L300
; https://github.com/tauri-apps/tauri/pull/10106
ManifestDPIAwareness PerMonitorV2

!if "{{compression}}" == "none"
  SetCompress off
!else
  ; Set the compression algorithm. We default to LZMA.
  SetCompressor /SOLID "{{compression}}"
!endif

; Keep above !include to stay ahead of any plugin command
; see https://github.com/tauri-apps/tauri/pull/15422#discussion_r3289239624
{{#if signed_plugins_path}}
!addplugindir "{{signed_plugins_path}}"
{{/if}}

!include MUI2.nsh
!include FileFunc.nsh
!include x64.nsh
!include WordFunc.nsh
!include "utils.nsh"
!include "FileAssociation.nsh"
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"
!include "Win\RestartManager.nsh"
!include "StrFunc.nsh"
${StrCase}
${StrLoc}

{{#if installer_hooks}}
!include "{{installer_hooks}}"
{{/if}}

!define WEBVIEW2APPGUID "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

!define MANUFACTURER "{{manufacturer}}"
!define PRODUCTNAME "{{product_name}}"
!define VERSION "{{version}}"
!define VERSIONWITHBUILD "{{version_with_build}}"
!define HOMEPAGE "{{homepage}}"
!define INSTALLMODE "{{install_mode}}"
!define LICENSE "{{license}}"
!define INSTALLERICON "{{installer_icon}}"
!define SIDEBARIMAGE "{{sidebar_image}}"
!define HEADERIMAGE "{{header_image}}"
!define UNINSTALLERICON "{{uninstaller_icon}}"
!define UNINSTALLERHEADERIMAGE "{{uninstaller_header_image}}"
!define MAINBINARYNAME "{{main_binary_name}}"
!define MAINBINARYSRCPATH "{{main_binary_path}}"
!define BUNDLEID "{{bundle_id}}"
!define COPYRIGHT "{{copyright}}"
!define OUTFILE "{{out_file}}"
!define ARCH "{{arch}}"
!define ADDITIONALPLUGINSPATH "{{additional_plugins_path}}"
!define ALLOWDOWNGRADES "{{allow_downgrades}}"
!define DISPLAYLANGUAGESELECTOR "{{display_language_selector}}"
!define INSTALLWEBVIEW2MODE "{{install_webview2_mode}}"
!define WEBVIEW2INSTALLERARGS "{{webview2_installer_args}}"
!define WEBVIEW2BOOTSTRAPPERPATH "{{webview2_bootstrapper_path}}"
!define WEBVIEW2INSTALLERPATH "{{webview2_installer_path}}"
!define MINIMUMWEBVIEW2VERSION "{{minimum_webview2_version}}"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}"
!define MANUKEY "Software\${MANUFACTURER}"
!define MANUPRODUCTKEY "${MANUKEY}\${PRODUCTNAME}"
!define UNINSTALLERSIGNCOMMAND "{{uninstaller_sign_cmd}}"
!define ESTIMATEDSIZE "{{estimated_size}}"
!define STARTMENUFOLDER "{{start_menu_folder}}"

Var PassiveMode
Var UpdateMode
Var CmdUpdate
Var NoShortcutMode
Var WixMode
Var OldMainBinaryName
Var InstalledVersion
Var InstalledPath
Var MachineUpdate
Var InstalledAction
Var CloseLabel
Var CloseAttempts
Var QuitSent
Var LatestInstalledVersion
Var LatestStatusShown
; [팔공 업무도구] 설치 구성 요소 (1=설치). 고른 값은 제거 정보 키에 남겨 업데이트 때 그대로 쓴다.
Var CompPdf
Var CompAuto
Var CompDefault
Var CompFinder
Var CompDesktop
Var CompShown
Var CompPdfBox
Var CompAutoBox
Var CompDefaultBox
Var CompFinderBox
Var CompDesktopBox

Name "${PRODUCTNAME}"
BrandingText "${COPYRIGHT}"
OutFile "${OUTFILE}"

; We don't actually use this value as default install path,
; it's just for nsis to append the product name folder in the directory selector
; https://nsis.sourceforge.io/Reference/InstallDir
!define PLACEHOLDER_INSTALL_DIR "placeholder\PalgongPDF"
InstallDir "${PLACEHOLDER_INSTALL_DIR}"

VIProductVersion "${VERSIONWITHBUILD}"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "CompanyName" "${MANUFACTURER}"
VIAddVersionKey "FileDescription" "${PRODUCTNAME}"
VIAddVersionKey "LegalCopyright" "${COPYRIGHT}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

# additional plugins
!addplugindir "${ADDITIONALPLUGINSPATH}"

; Uninstaller signing command
!if "${UNINSTALLERSIGNCOMMAND}" != ""
  !uninstfinalize '${UNINSTALLERSIGNCOMMAND}'
!endif

; Handle install mode, `perUser`, `perMachine` or `both`
!if "${INSTALLMODE}" == "perMachine"
  RequestExecutionLevel admin
!endif

!if "${INSTALLMODE}" == "currentUser"
  RequestExecutionLevel user
!endif

!if "${INSTALLMODE}" == "both"
  !define MULTIUSER_MUI
  !define MULTIUSER_INSTALLMODE_INSTDIR "PalgongPDF"
  !define MULTIUSER_INSTALLMODE_COMMANDLINE
  !if "${ARCH}" == "x64"
    !define MULTIUSER_USE_PROGRAMFILES64
  !else if "${ARCH}" == "arm64"
    !define MULTIUSER_USE_PROGRAMFILES64
  !endif
  !define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_KEY "${UNINSTKEY}"
  !define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_VALUENAME "CurrentUser"
  !define MULTIUSER_INSTALLMODEPAGE_SHOWUSERNAME
  !define MULTIUSER_INSTALLMODE_FUNCTION RestorePreviousInstallLocation
  !define MULTIUSER_EXECUTIONLEVEL Highest
  !include MultiUser.nsh
!endif

; Installer icon
!if "${INSTALLERICON}" != ""
  !define MUI_ICON "${INSTALLERICON}"
!endif

; Installer sidebar image
!if "${SIDEBARIMAGE}" != ""
  !define MUI_WELCOMEFINISHPAGE_BITMAP "${SIDEBARIMAGE}"
!endif

; Enable header images for installer and uninstaller pages when either image is configured.
!if "${HEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
!else if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
!endif

; Installer header image
!if "${HEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE_BITMAP "${HEADERIMAGE}"
!endif

; Uninstaller header image
!if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE_UNBITMAP "${UNINSTALLERHEADERIMAGE}"
!endif

; Uninstaller icon
!if "${UNINSTALLERICON}" != ""
  !define MUI_UNICON "${UNINSTALLERICON}"
!endif

; Define registry key to store installer language
!define MUI_LANGDLL_REGISTRY_ROOT "HKCU"
!define MUI_LANGDLL_REGISTRY_KEY "${MANUPRODUCTKEY}"
!define MUI_LANGDLL_REGISTRY_VALUENAME "Installer Language"

; Installer pages, must be ordered as they appear
Page custom PageInstalled PageLeaveInstalled

; 1. Welcome Page
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfInstalledOrPassive
!define MUI_PAGE_CUSTOMFUNCTION_SHOW WelcomeShow
!define MUI_WELCOMEPAGE_TEXT "안녕하세요,$\r$\n대구시 어딘가에서 근무하고 있는 동료 공무원입니다.$\r$\n$\r$\nPDF 편집이 너무 귀찮아서 한달동안 만들었습니다.$\r$\n아마 저만 귀찮았던 건 아닐 거라 공유해 봅니다.$\r$\n$\r$\n어떤 문서도 PC 밖으로 나가지 않습니다.$\r$\n시중에 있는 어떤 PDF편집툴보다 빠르고 가볍습니다. (약 12MB)$\r$\n$\r$\n부디 유용하게 사용하시고,$\r$\n조금이라도 일찍 퇴근하시길 바랍니다."
!insertmacro MUI_PAGE_WELCOME

; [팔공PDF] 시작 화면 본문 칸 폭을 배율에 맞춰 368px(창 오른쪽 끝 가까이)까지 넓힌다.
Function WelcomeShow
  System::Call "user32::GetDpiForWindow(p $mui.WelcomePage) i .r0"
  ${If} $0 <= 0
    StrCpy $0 96
  ${EndIf}
  System::Call "*(i, i, i, i) p .r1"
  System::Call "user32::GetWindowRect(p $mui.WelcomePage.Text, p r1)"
  System::Call "user32::MapWindowPoints(p 0, p $mui.WelcomePage, p r1, i 2)"
  System::Call "*$1(i .r2, i .r3, i .r4, i .r5)"
  System::Call "user32::GetClientRect(p $mui.WelcomePage, p r1)"
  System::Call "*$1(i, i, i .r7, i)"
  System::Free $1
  IntOp $5 $5 - $3
  IntOp $6 368 * $0
  IntOp $6 $6 / 96
  IntOp $8 $7 - $2
  ${If} $6 > $8
    StrCpy $6 $8
  ${EndIf}
  System::Call "user32::SetWindowPos(p $mui.WelcomePage.Text, p 0, i r2, i r3, i r6, i r5, i 0x16)"
FunctionEnd

; 2. License Page (if defined)
!if "${LICENSE}" != ""
  !define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfInstalledOrPassive
  !insertmacro MUI_PAGE_LICENSE "${LICENSE}"
!endif

; 3. Install mode (if it is set to `both`)
!if "${INSTALLMODE}" == "both"
  !define MULTIUSER_PAGE_CUSTOMFUNCTION_PRE SkipIfInstalledOrPassive
  !insertmacro MULTIUSER_PAGE_INSTALLMODE
!endif

; 4. Custom page to ask user if he wants to reinstall/uninstall
;    only if a previous installation was detected
Var ReinstallPageCheck
Page custom PageReinstall PageLeaveReinstall

; Find a previous WiX installation and set $R6 to its uninstall registry key, or to "" if none.
;
; A WiX installer stores the installation info in registry
; using a UUID and so we have to loop through all keys under
; `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`
; and check if `DisplayName` and `Publisher` keys match ${PRODUCTNAME} and ${MANUFACTURER}
;
; This has a potential issue that there maybe another installation that matches
; our ${PRODUCTNAME} and ${MANUFACTURER} but wasn't installed by our WiX installer,
; however, this should be fine since the user will have to confirm the uninstallation
; and they can chose to abort it if doesn't make sense.
Function FindWixInstall
  StrCpy $R6 ""
  StrCpy $0 0
  wix_loop:
    EnumRegKey $1 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall" $0
    StrCmp $1 "" wix_loop_done ; Exit loop if there is no more keys to loop on
    IntOp $0 $0 + 1
    ReadRegStr $R0 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "DisplayName"
    ReadRegStr $R1 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "Publisher"
    StrCmp "$R0$R1" "${PRODUCTNAME}${MANUFACTURER}" 0 wix_loop
    ReadRegStr $R0 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "UninstallString"
    ${StrCase} $R1 $R0 "L"
    ${StrLoc} $R0 $R1 "msiexec" ">"
    StrCmp $R0 0 0 wix_loop_done
    StrCpy $R6 "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1"
  wix_loop_done:
FunctionEnd

Function PageReinstall
  ; Uninstall previous WiX installation if exists.
  Call FindWixInstall
  ${If} $R6 != ""
    StrCpy $WixMode 1
    Goto compare_version
  ${EndIf}

  ; NSIS installations use PageInstalled.
  Abort

  ; Compare this installar version with the existing installation
  ; and modify the messages presented to the user accordingly
  compare_version:
  StrCpy $R4 "$(older)"
  ${If} $WixMode = 1
    ReadRegStr $R0 HKLM "$R6" "DisplayVersion"
  ${Else}
    ReadRegStr $R0 SHCTX "${UNINSTKEY}" "DisplayVersion"
  ${EndIf}
  ${IfThen} $R0 == "" ${|} StrCpy $R4 "$(unknown)" ${|}

  nsis_tauri_utils::SemverCompare "${VERSION}" $R0
  Pop $R0

  ; Read the install choice header through $R5 so a custom language file that only
  ; defines the misspelled `choowHowToInstall` still shows its own text
  ; TODO: remove the `choowHowToInstall` fallback in a future major version
  StrCpy $R5 "$(chooseHowToInstall)"
  ${IfThen} $R5 == "" ${|} StrCpy $R5 "$(choowHowToInstall)" ${|}

  ; Reinstalling the same version
  ${If} $R0 = 0
    StrCpy $R1 "$(alreadyInstalledLong)"
    StrCpy $R2 "$(addOrReinstall)"
    StrCpy $R3 "$(uninstallApp)"
    !insertmacro MUI_HEADER_TEXT "$(alreadyInstalled)" "$(chooseMaintenanceOption)"
  ; Upgrading
  ${ElseIf} $R0 = 1
    StrCpy $R1 "$(olderOrUnknownVersionInstalled)"
    StrCpy $R2 "$(uninstallBeforeInstalling)"
    StrCpy $R3 "$(dontUninstall)"
    !insertmacro MUI_HEADER_TEXT "$(alreadyInstalled)" "$R5"
  ; Downgrading
  ${ElseIf} $R0 = -1
    StrCpy $R1 "$(newerVersionInstalled)"
    StrCpy $R2 "$(uninstallBeforeInstalling)"
    !if "${ALLOWDOWNGRADES}" == "true"
      StrCpy $R3 "$(dontUninstall)"
    !else
      StrCpy $R3 "$(dontUninstallDowngrade)"
    !endif
    !insertmacro MUI_HEADER_TEXT "$(alreadyInstalled)" "$R5"
  ${Else}
    Abort
  ${EndIf}

  ; Skip showing the page if passive
  ;
  ; Note that we don't call this earlier at the beginning
  ; of this function because we need to populate some variables
  ; related to current installed version if detected and whether
  ; we are downgrading or not.
  ${If} $PassiveMode = 1
    Call PageLeaveReinstall
  ${Else}
    nsDialogs::Create 1018
    Pop $R4
    ${IfThen} $(^RTL) = 1 ${|} nsDialogs::SetRTL $(^RTL) ${|}

    ${NSD_CreateLabel} 0 0 100% 24u $R1
    Pop $R1

    ${NSD_CreateRadioButton} 30u 50u -30u 8u $R2
    Pop $R2
    ${NSD_OnClick} $R2 PageReinstallUpdateSelection

    ${NSD_CreateRadioButton} 30u 70u -30u 8u $R3
    Pop $R3
    ; Disable this radio button if downgrading and downgrades are disabled
    !if "${ALLOWDOWNGRADES}" == "false"
      ${IfThen} $R0 = -1 ${|} EnableWindow $R3 0 ${|}
    !endif
    ${NSD_OnClick} $R3 PageReinstallUpdateSelection

    ; Check the first radio button if this the first time
    ; we enter this page or if the second button wasn't
    ; selected the last time we were on this page
    ${If} $ReinstallPageCheck <> 2
      SendMessage $R2 ${BM_SETCHECK} ${BST_CHECKED} 0
    ${Else}
      SendMessage $R3 ${BM_SETCHECK} ${BST_CHECKED} 0
    ${EndIf}

    ${NSD_SetFocus} $R2
    nsDialogs::Show
  ${EndIf}
FunctionEnd
Function PageReinstallUpdateSelection
  ${NSD_GetState} $R2 $R1
  ${If} $R1 == ${BST_CHECKED}
    StrCpy $ReinstallPageCheck 1
  ${Else}
    StrCpy $ReinstallPageCheck 2
  ${EndIf}
FunctionEnd
Function PageLeaveReinstall
  ${NSD_GetState} $R2 $R1

  ; If migrating from Wix, always uninstall
  ${If} $WixMode = 1
    Goto reinst_uninstall
  ${EndIf}

  ; In update mode, always proceeds without uninstalling
  ${If} $UpdateMode = 1
    Goto reinst_done
  ${EndIf}

  ; $R0 holds whether same(0)/upgrading(1)/downgrading(-1) version
  ; $R1 holds the radio buttons state:
  ;   1 => first choice was selected
  ;   0 => second choice was selected
  ${If} $R0 = 0 ; Same version, proceed
    ${If} $R1 = 1              ; User chose to add/reinstall
      Goto reinst_done
    ${Else}                    ; User chose to uninstall
      Goto reinst_uninstall
    ${EndIf}
  ${ElseIf} $R0 = 1 ; Upgrading
    ${If} $R1 = 1              ; User chose to uninstall
      Goto reinst_uninstall
    ${Else}
      Goto reinst_done         ; User chose NOT to uninstall
    ${EndIf}
  ${ElseIf} $R0 = -1 ; Downgrading
    ${If} $R1 = 1              ; User chose to uninstall
      Goto reinst_uninstall
    ${Else}
      Goto reinst_done         ; User chose NOT to uninstall
    ${EndIf}
  ${EndIf}

  reinst_uninstall:
    HideWindow
    ClearErrors

    ${If} $WixMode = 1
      ReadRegStr $R1 HKLM "$R6" "UninstallString"
      ExecWait '$R1' $0
    ${Else}
      ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" ""
      ReadRegStr $R1 SHCTX "${UNINSTKEY}" "UninstallString"
      ${IfThen} $UpdateMode = 1 ${|} StrCpy $R1 "$R1 /UPDATE" ${|} ; append /UPDATE
      ${IfThen} $PassiveMode = 1 ${|} StrCpy $R1 "$R1 /P" ${|} ; append /P
      StrCpy $R1 "$R1 _?=$4" ; append uninstall directory
      ExecWait '$R1' $0
    ${EndIf}

    BringToFront

    ${IfThen} ${Errors} ${|} StrCpy $0 2 ${|} ; ExecWait failed, set fake exit code

    ${If} $0 <> 0
    ${OrIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      ; User cancelled wix uninstaller? return to select un/reinstall page
      ${If} $WixMode = 1
      ${AndIf} $0 = 1602
        Abort
      ${EndIf}

      ; User cancelled NSIS uninstaller? return to select un/reinstall page
      ${If} $0 = 1
        Abort
      ${EndIf}

      ; Other errors? show generic error message and return to select un/reinstall page
      MessageBox MB_ICONEXCLAMATION "$(unableToUninstall)"
      Abort
    ${EndIf}

    ; The NSIS uninstaller was run in place (`_?=`), so it cannot delete itself
    ; and the install directory, clean them up here once the uninstall succeeded
    ; https://nsis.sourceforge.io/Docs/Chapter3.html#:~:text=path%20contains%20spaces.-,3.2.3%20Examples,-installer.exe%20/NCRC
    ${If} $WixMode = 0
    ${AndIf} $4 != ""
      Delete "$4\uninstall.exe"
      RMDir "$4"
    ${EndIf}
  reinst_done:
FunctionEnd

; 5. Choose install directory page
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfInstalledOrPassive
!insertmacro MUI_PAGE_DIRECTORY

; [팔공 업무도구] 5-1. 구성 요소 고르기 (기본은 모두 선택)
;   ☑ 팔공PDF
;     ㄴ☑ 대구시 공무원용 업무자동화 도구(beta)
;     ㄴ☑ 팔공PDF를 기본 프로그램으로
;   ☑ 팔공Finder
Page custom PageComponents PageComponentsLeave

!macro SetLnkAumid shortcut aumid
  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
  ${If} $0 P<> 0
    ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
    ${If} $1 P<> 0
      ${IPersistFile::Load} $1 '("${shortcut}", ${STGM_READWRITE})'
      ${IUnknown::QueryInterface} $0 '("${IID_IPropertyStore}",.r2)'
      ${If} $2 P<> 0
        System::Call 'Oleaut32::SysAllocString(w "${aumid}") i.r3'
        System::Call '*${SYSSTRUCT_PROPERTYKEY}(${PKEY_AppUserModel_ID})p.r4'
        System::Call '*${SYSSTRUCT_PROPVARIANT}(${VT_BSTR},,&i4 $3)p.r5'
        ${IPropertyStore::SetValue} $2 '($4,$5)'
        System::Call 'Oleaut32::SysFreeString($3)'
        System::Free $4
        System::Free $5
        ${IPropertyStore::Commit} $2 ""
        ${IUnknown::Release} $2 ""
        ${IPersistFile::Save} $1 '("${shortcut}",1)'
      ${EndIf}
      ${IUnknown::Release} $1 ""
    ${EndIf}
    ${IUnknown::Release} $0 ""
  ${EndIf}
!macroend

; 지난 설치에서 고른 값(없으면 모두 1)
Function ReadComponents
  ReadRegDWORD $CompPdf SHCTX "${UNINSTKEY}" "CompPdf"
  ${IfThen} $CompPdf == "" ${|} StrCpy $CompPdf 1 ${|}
  ReadRegDWORD $CompAuto SHCTX "${UNINSTKEY}" "CompAuto"
  ${IfThen} $CompAuto == "" ${|} StrCpy $CompAuto 1 ${|}
  ReadRegDWORD $CompFinder SHCTX "${UNINSTKEY}" "CompFinder"
  ${IfThen} $CompFinder == "" ${|} StrCpy $CompFinder 1 ${|}
  ReadRegDWORD $CompDesktop SHCTX "${UNINSTKEY}" "CompDesktop"
  ${IfThen} $CompDesktop == "" ${|} StrCpy $CompDesktop 1 ${|}
  StrCpy $CompDefault 1
FunctionEnd

!macro RemoveOwnDesktopShortcut lnk
  ${If} ${FileExists} "${lnk}"
    !insertmacro IsShortcutTarget "${lnk}" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "${lnk}"
      Delete "${lnk}"
    ${ElseIf} $OldMainBinaryName != ""
      !insertmacro IsShortcutTarget "${lnk}" "$INSTDIR\$OldMainBinaryName"
      Pop $0
      ${If} $0 = 1
        !insertmacro UnpinShortcut "${lnk}"
        Delete "${lnk}"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

Function PageComponents
  ${If} ${Silent}
  ${OrIf} $CmdUpdate = 1
  ${OrIf} $PassiveMode = 1
    Abort
  ${EndIf}
  Call ReadComponents
  StrCpy $CompShown 1
  !insertmacro MUI_HEADER_TEXT "구성 요소 선택" "설치할 프로그램을 고르세요. 나중에 다시 설치해서 바꿀 수 있습니다."
  nsDialogs::Create 1018
  Pop $0
  ${IfThen} $(^RTL) = 1 ${|} nsDialogs::SetRTL $(^RTL) ${|}

  ${NSD_CreateCheckbox} 0 4u 100% 12u "팔공PDF"
  Pop $CompPdfBox
  ${NSD_CreateLabel} 13u 17u 95% 10u "PDF 보기·편집·변환"
  Pop $0
  SetCtlColors $0 808080 transparent
  ${NSD_CreateCheckbox} 13u 31u 95% 12u "대구시 공무원용 업무자동화 도구(beta)"
  Pop $CompAutoBox
  ${NSD_CreateCheckbox} 13u 46u 95% 12u "팔공PDF를 기본 프로그램으로"
  Pop $CompDefaultBox
  ${NSD_CreateCheckbox} 0 70u 100% 12u "팔공Finder"
  Pop $CompFinderBox
  ${NSD_CreateLabel} 13u 83u 95% 10u "PC의 문서를 내용으로 찾기"
  Pop $0
  SetCtlColors $0 808080 transparent
  ${NSD_CreateCheckbox} 0 100u 100% 12u "바탕 화면에 바로가기 만들기"
  Pop $CompDesktopBox

  ${If} $CompPdf = 1
    ${NSD_Check} $CompPdfBox
  ${EndIf}
  ${If} $CompAuto = 1
    ${NSD_Check} $CompAutoBox
  ${EndIf}
  ${If} $CompDefault = 1
    ${NSD_Check} $CompDefaultBox
  ${EndIf}
  ${If} $CompFinder = 1
    ${NSD_Check} $CompFinderBox
  ${EndIf}
  ${If} $CompDesktop = 1
    ${NSD_Check} $CompDesktopBox
  ${EndIf}
  ${NSD_OnClick} $CompPdfBox CompOnClick
  ${NSD_OnClick} $CompFinderBox CompOnClick
  Call CompRefresh
  nsDialogs::Show
FunctionEnd

; 팔공PDF를 끄면 아래 두 항목도 끄고 흐리게. 둘 다 끄면 「다음」을 막는다.
Function CompOnClick
  Pop $0
  Call CompRefresh
FunctionEnd

Function CompRefresh
  ${NSD_GetState} $CompPdfBox $1
  ${NSD_GetState} $CompFinderBox $2
  ${If} $1 == ${BST_CHECKED}
    EnableWindow $CompAutoBox 1
    EnableWindow $CompDefaultBox 1
  ${Else}
    ${NSD_Uncheck} $CompAutoBox
    ${NSD_Uncheck} $CompDefaultBox
    EnableWindow $CompAutoBox 0
    EnableWindow $CompDefaultBox 0
  ${EndIf}
  GetDlgItem $3 $HWNDPARENT 1
  ${If} $1 == ${BST_CHECKED}
  ${OrIf} $2 == ${BST_CHECKED}
    EnableWindow $3 1
  ${Else}
    EnableWindow $3 0
  ${EndIf}
FunctionEnd

Function PageComponentsLeave
  ${NSD_GetState} $CompPdfBox $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $CompPdf 1
  ${Else}
    StrCpy $CompPdf 0
  ${EndIf}
  ${NSD_GetState} $CompAutoBox $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $CompAuto 1
  ${Else}
    StrCpy $CompAuto 0
  ${EndIf}
  ${NSD_GetState} $CompDefaultBox $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $CompDefault 1
  ${Else}
    StrCpy $CompDefault 0
  ${EndIf}
  ${NSD_GetState} $CompFinderBox $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $CompFinder 1
  ${Else}
    StrCpy $CompFinder 0
  ${EndIf}
  ${NSD_GetState} $CompDesktopBox $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $CompDesktop 1
  ${Else}
    StrCpy $CompDesktop 0
  ${EndIf}
FunctionEnd

; 팔공Finder 바로가기 (시작 메뉴·바탕 화면). 업데이트로 처음 넘어온 경우에도 한 번은 만든다.
Function CreateFinderShortcuts
  ${If} $NoShortcutMode = 1
    Return
  ${EndIf}
  ReadRegDWORD $0 SHCTX "${UNINSTKEY}" "FinderShortcutDone"
  ${If} $0 != 1
  ${OrIf} $CompShown = 1
    CreateShortcut "$SMPROGRAMS\팔공Finder.lnk" "$INSTDIR\${MAINBINARYNAME}.exe" "--app finder" "$INSTDIR\finder.ico" 0
    !insertmacro SetLnkAumid "$SMPROGRAMS\팔공Finder.lnk" "kr.palgongpdf.finder"
  ${EndIf}
  ${If} $CompDesktop = 1
    ${If} $0 != 1
    ${OrIf} $CompShown = 1
    ${OrIf} $UpdateMode = 1
      CreateShortcut "$DESKTOP\팔공Finder.lnk" "$INSTDIR\${MAINBINARYNAME}.exe" "--app finder" "$INSTDIR\finder.ico" 0
      !insertmacro SetLnkAumid "$DESKTOP\팔공Finder.lnk" "kr.palgongpdf.finder"
    ${EndIf}
  ${Else}
    !insertmacro RemoveOwnDesktopShortcut "$DESKTOP\팔공Finder.lnk"
  ${EndIf}
  WriteRegDWORD SHCTX "${UNINSTKEY}" "FinderShortcutDone" 1
FunctionEnd

; 6. Start menu shortcut page
Var AppStartMenuFolder
!if "${STARTMENUFOLDER}" != ""
  !define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfInstalledOrPassive
  !define MUI_STARTMENUPAGE_DEFAULTFOLDER "${STARTMENUFOLDER}"
!else
  !define MUI_PAGE_CUSTOMFUNCTION_PRE Skip
!endif
!insertmacro MUI_PAGE_STARTMENU Application $AppStartMenuFolder

; 7. Installation page
Page custom PageClosePalgong PageLeaveClosePalgong
!insertmacro MUI_PAGE_INSTFILES

; 8. Finish page
;
; Don't auto jump to finish page after installation page,
; because the installation page has useful info that can be used debug any issues with the installer.
!define MUI_FINISHPAGE_NOAUTOCLOSE
; [팔공PDF] 마침 화면: 기본 체크된 「팔공PDF 실행」과 기본 해제된 「기본 PDF 뷰어로 설정」을 둔다.
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "지금 실행"
!define MUI_FINISHPAGE_RUN_FUNCTION RunMainBinary
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
!define MUI_PAGE_CUSTOMFUNCTION_SHOW FinishShow
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE FinishLeave
!insertmacro MUI_PAGE_FINISH

Function FinishShow
  ${If} $CompFinder = 1
    ${NSD_SetText} $mui.FinishPage.Run "지금 팔공Finder 실행"
  ${Else}
    ${NSD_SetText} $mui.FinishPage.Run "지금 팔공PDF 실행"
  ${EndIf}
  ${If} $LatestInstalledVersion != ""
    ${NSD_SetText} $mui.FinishPage.Text "최신 버전 $LatestInstalledVersion으로 설치했어요.$\r$\n$\r$\n설치 마법사를 닫으려면 [마침]을 누르세요."
  ${EndIf}
FunctionEnd

; [팔공 업무도구] Finder를 골랐으면 Finder 창(첫 색인이 바로 보이게), 아니면 팔공PDF
Function RunMainBinary
  ${If} $CompFinder = 1
    nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "--app finder"
  ${Else}
    nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
  ${EndIf}
FunctionEnd

; 구성 요소에서 「팔공PDF를 기본 프로그램으로」를 골랐으면 마칠 때 Windows 기본 앱 설정을 연다
Function FinishLeave
  ${If} $CompShown = 1
  ${AndIf} $CompPdf = 1
  ${AndIf} $CompDefault = 1
    Call SetDefaultPdf
  ${EndIf}
FunctionEnd

; [팔공PDF] 마침 화면에서 「기본 PDF 뷰어로 설정」이 체크된 경우 --set-default를 실행한다.
Function SetDefaultPdf
  Exec '"$INSTDIR\${MAINBINARYNAME}.exe" --set-default'
FunctionEnd

; Uninstaller Pages
; 1. Confirm uninstall page
Var DeleteAppDataCheckbox
Var DeleteAppDataCheckboxState
!define /ifndef WS_EX_LAYOUTRTL         0x00400000
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.ConfirmShow
Function un.ConfirmShow ; Add add a `Delete app data` check box
  ; $1 inner dialog HWND
  ; $2 window DPI
  ; $3 style
  ; $4 x
  ; $5 y
  ; $6 width
  ; $7 height
  FindWindow $1 "#32770" "" $HWNDPARENT ; Find inner dialog
  System::Call "user32::GetDpiForWindow(p r1) i .r2"
  ${If} $(^RTL) = 1
    StrCpy $3 "${__NSD_CheckBox_EXSTYLE} | ${WS_EX_LAYOUTRTL}"
    IntOp $4 50 * $2
  ${Else}
    StrCpy $3 "${__NSD_CheckBox_EXSTYLE}"
    IntOp $4 0 * $2
  ${EndIf}
  IntOp $5 100 * $2
  IntOp $6 400 * $2
  IntOp $7 25 * $2
  IntOp $4 $4 / 96
  IntOp $5 $5 / 96
  IntOp $6 $6 / 96
  IntOp $7 $7 / 96
  System::Call 'user32::CreateWindowEx(i r3, w "${__NSD_CheckBox_CLASS}", w "$(deleteAppData)", i ${__NSD_CheckBox_STYLE}, i r4, i r5, i r6, i r7, p r1, i0, i0, i0) i .s'
  Pop $DeleteAppDataCheckbox
  SendMessage $HWNDPARENT ${WM_GETFONT} 0 0 $1
  SendMessage $DeleteAppDataCheckbox ${WM_SETFONT} $1 1
FunctionEnd
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE un.ConfirmLeave
Function un.ConfirmLeave
  SendMessage $DeleteAppDataCheckbox ${BM_GETCHECK} 0 0 $DeleteAppDataCheckboxState
FunctionEnd
!define MUI_PAGE_CUSTOMFUNCTION_PRE un.SkipIfPassive
!insertmacro MUI_UNPAGE_CONFIRM

; 2. Uninstalling Page
!insertmacro MUI_UNPAGE_INSTFILES

;Languages
; PageReinstall reads the misspelled `choowHowToInstall` as a fallback, and makensis warns
; about a language string that is read but never set, so default it to an empty string for
; every language. This runs before the language files are included, so a custom language
; file that only defines the old spelling overrides the default and the fallback shows its
; text. `0` as the language id means the language inserted right above.
; TODO: remove the `choowHowToInstall` fallback in a future major version
{{#each languages}}
!insertmacro MUI_LANGUAGE "{{this}}"
LangString choowHowToInstall 0 ""
{{/each}}
!insertmacro MUI_RESERVEFILE_LANGDLL
{{#each language_files}}
  !include "{{this}}"
{{/each}}

; [팔공PDF] WebView2 런타임이 설치되어 있는지 확인한다(빈 값 또는 0.0.0.0이면 미설치로 간주).
Function CheckWebView2Installed
  ${If} ${RunningX64}
    ReadRegStr $4 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${Else}
    ReadRegStr $4 HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${EndIf}
  ${If} $4 == ""
  ${OrIf} $4 == "0.0.0.0"
    ReadRegStr $4 HKCU "Software\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${EndIf}
  ${If} $4 == ""
  ${OrIf} $4 == "0.0.0.0"
    MessageBox MB_ICONSTOP|MB_OK "팔공PDF를 실행하려면 Microsoft Edge WebView2 런타임이 필요합니다. 이 PC에는 설치되어 있지 않아 설치를 중단합니다. 정보화 담당자에게 WebView2 런타임 설치를 요청해 주세요." /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

Function ReadInstalledPath
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "UninstallString"
  StrCpy $InstalledPath ""
  ${IfThen} $0 == "" ${|} Return ${|}
  ReadRegStr $InstalledVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
  ReadRegStr $InstalledPath SHCTX "${MANUPRODUCTKEY}" ""
  ${If} $InstalledPath == ""
    ReadRegStr $InstalledPath SHCTX "${UNINSTKEY}" "InstallLocation"
    StrCpy $1 $InstalledPath 1
    ${IfThen} $1 == '$\"' ${|} StrCpy $InstalledPath $InstalledPath -1 1 ${|}
  ${EndIf}
FunctionEnd

Function FindInstalledPalgong
  ; Leave the existing WiX migration path in charge when a WiX install exists.
  Call FindWixInstall
  ${IfThen} $R6 != "" ${|} Return ${|}

  ${GetOptions} $CMDLINE "/PALGONGALLUSERS" $0
  ${If} ${Errors}
    SetShellVarContext current
    Call ReadInstalledPath
  ${EndIf}
  ${If} $InstalledPath == ""
    SetShellVarContext all
    Call ReadInstalledPath
    ${If} $InstalledPath == ""
      !insertmacro SetContext
      Return
    ${EndIf}
    StrCpy $MachineUpdate 1
  ${EndIf}
  !if "${INSTALLMODE}" == "both"
    ${If} $MachineUpdate = 1
      StrCpy $MultiUser.InstallMode "AllUsers"
    ${Else}
      StrCpy $MultiUser.InstallMode "CurrentUser"
    ${EndIf}
  !endif
  StrCpy $INSTDIR $InstalledPath

  nsis_tauri_utils::SemverCompare "${VERSION}" $InstalledVersion
  Pop $InstalledAction
  ${If} $InstalledAction = -1
    MessageBox MB_ICONSTOP|MB_OK "더 새 버전(팔공PDF $InstalledVersion)이 설치되어 있어 설치를 멈춥니다." /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  ${IfThen} $InstalledVersion == "" ${|} StrCpy $InstalledVersion "$(unknown)" ${|}
  StrCpy $UpdateMode 1
FunctionEnd

Function ElevateMachineUpdate
  ${IfThen} $MachineUpdate != 1 ${|} Return ${|}
  System::Call 'shell32::IsUserAnAdmin() i.r0'
  ${IfThen} $0 != 0 ${|} Return ${|}

  ${GetParameters} $0
  ClearErrors
  ExecShell "runas" "$EXEPATH" "/PALGONGALLUSERS $0" SW_SHOWNORMAL
  ${If} ${Errors}
    SetErrorLevel 1
    Abort
  ${EndIf}
  Quit
FunctionEnd

Function SetActionButtons
  GetDlgItem $1 $HWNDPARENT 1
  ${NSD_SetText} $1 $0
  GetDlgItem $1 $HWNDPARENT 2
  ${NSD_SetText} $1 "취소"
  GetDlgItem $1 $HWNDPARENT 3
  ShowWindow $1 ${SW_HIDE}
FunctionEnd

Function ShowBackButton
  GetDlgItem $1 $HWNDPARENT 3
  ShowWindow $1 ${SW_SHOW}
FunctionEnd

Function PageInstalled
  ${If} $InstalledPath == ""
  ${OrIf} $PassiveMode = 1
    Abort
  ${EndIf}
  ${If} $MachineUpdate = 1
    ${GetOptions} $CMDLINE "/PALGONGALLUSERS" $0
    ${IfNot} ${Errors}
      ; The unelevated installer already accepted this page.
      Call ElevateMachineUpdate
      Abort
    ${EndIf}
  ${EndIf}

  nsDialogs::Create 1018
  Pop $0
  ${IfThen} $0 == error ${|} Abort ${|}
  ${If} $InstalledAction = 0
    !insertmacro MUI_HEADER_TEXT "팔공PDF 다시 설치" ""
    ${NSD_CreateLabel} 0 6u 100% 24u "팔공PDF $InstalledVersion이 이미 설치되어 있습니다. 다시 설치할까요?"
    Pop $0
    StrCpy $0 "다시 설치"
  ${Else}
    !insertmacro MUI_HEADER_TEXT "팔공PDF 업데이트" ""
    ${NSD_CreateLabel} 0 6u 100% 24u "팔공PDF $InstalledVersion이 설치되어 있습니다. ${VERSION}으로 업데이트할까요?"
    Pop $0
    ${NSD_CreateLabel} 0 34u 100% 16u "설정, 도장, 최근 문서는 그대로 남습니다."
    Pop $0
    StrCpy $0 "업데이트"
  ${EndIf}
  Call SetActionButtons
  nsDialogs::Show
FunctionEnd

Function PageLeaveInstalled
  Call ElevateMachineUpdate
  Call ShowBackButton
FunctionEnd


Function .onInit
  ${GetOptions} $CMDLINE "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ${GetOptions} $CMDLINE "/NS" $NoShortcutMode
  ${IfNot} ${Errors}
    StrCpy $NoShortcutMode 1
  ${EndIf}

  ${GetOptions} $CMDLINE "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
    StrCpy $CmdUpdate 1
  ${EndIf}

  !if "${DISPLAYLANGUAGESELECTOR}" == "true"
    !insertmacro MUI_LANGDLL_DISPLAY
  !endif

  !insertmacro SetContext
  Call FindInstalledPalgong

  ; [팔공PDF] 시작 단계에서 WebView2 런타임 유무를 먼저 확인하고 없으면 설치를 중단한다.
  Call CheckWebView2Installed

  ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
    ; Set default install location
    !if "${INSTALLMODE}" == "perMachine"
      ${If} ${RunningX64}
        !if "${ARCH}" == "x64"
          StrCpy $INSTDIR "$PROGRAMFILES64\PalgongPDF"
        !else if "${ARCH}" == "arm64"
          StrCpy $INSTDIR "$PROGRAMFILES64\PalgongPDF"
        !else
          StrCpy $INSTDIR "$PROGRAMFILES\PalgongPDF"
        !endif
      ${Else}
        StrCpy $INSTDIR "$PROGRAMFILES\PalgongPDF"
      ${EndIf}
    !else if "${INSTALLMODE}" == "currentUser"
      StrCpy $INSTDIR "$LOCALAPPDATA\PalgongPDF"
    !endif

    Call RestorePreviousInstallLocation
  ${EndIf}


  !if "${INSTALLMODE}" == "both"
    ${If} $InstalledPath == ""
      !insertmacro MULTIUSER_INIT
    ${EndIf}
  !endif

  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
    Call ElevateMachineUpdate
  ${EndIf}

  ; Abort downgrades if they are disabled, in the modes that skip the reinstall page choice:
  ; silent, passive and update
  !if "${ALLOWDOWNGRADES}" == "false"
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    ; Compare with the same installation the reinstall page would: a WiX one first
    Call FindWixInstall
    ${If} $R6 != ""
      ReadRegStr $R0 HKLM "$R6" "DisplayVersion"
    ${Else}
      ReadRegStr $R0 SHCTX "${UNINSTKEY}" "DisplayVersion"
    ${EndIf}
    nsis_tauri_utils::SemverCompare "${VERSION}" $R0
    Pop $R0
    ; If downgrading
    ${If} $R0 = -1
      ${If} ${Silent}
        System::Call 'kernel32::AttachConsole(i -1)i.r0'
        ${If} $0 <> 0
          System::Call 'kernel32::GetStdHandle(i -11)i.r0'
          System::call 'kernel32::SetConsoleTextAttribute(i r0, i 0x0004)' ; set red color
          FileWrite $0 "$(silentDowngrades)"
        ${EndIf}
      ${Else}
        MessageBox MB_ICONSTOP "$(silentDowngrades)"
      ${EndIf}
      Abort
    ${EndIf}
  ${EndIf}
  !endif
FunctionEnd

Section WebView2
  ; [팔공PDF] webviewInstallMode=skip 및 .onInit 검사로 대체하므로 내려받기·설치를 수행하지 않는다.
SectionEnd

; Return the visible main window in $R5, if any.
Function FindVisiblePalgong
  StrCpy $R5 0
  System::Call 'user32::GetTopWindow(p 0) p.r0'
  ${DoWhile} $0 != 0
    System::Call 'user32::IsWindowVisible(p r0) i.r1'
    ${If} $1 != 0
      System::Call 'user32::GetWindowThreadProcessId(p r0, *i .r1) i'
      System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i r1) p.r2'
      ${If} $2 != 0
        StrCpy $4 ${NSIS_MAX_STRLEN}
        System::Call 'kernel32::QueryFullProcessImageNameW(p r2, i 0, w .r3, *i r4) i.r5'
        System::Call 'kernel32::CloseHandle(p r2) i'
        ${If} $5 != 0
        ${AndIf} $3 == "$INSTDIR\${MAINBINARYNAME}.exe"
          System::Call 'user32::GetWindowTextW(p r0, w .r3, i ${NSIS_MAX_STRLEN}) i'
          StrCpy $4 $3 8 -8
          ${If} $3 == "${PRODUCTNAME}"
          ${OrIf} $4 == " - ${PRODUCTNAME}"
            StrCpy $R5 $0
            Return
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
    System::Call 'user32::GetWindow(p r0, i 2) p.r0'
  ${Loop}
FunctionEnd

; Return 1 in $R4 while the executable is still in use, even when no window is visible.
Function CheckPalgongRunning
  StrCpy $R4 0
  StrCpy $R5 0
  ${IfNot} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    Return
  ${EndIf}
  Call FindVisiblePalgong
  ${If} $R5 != 0
    StrCpy $R4 1
    Return
  ${EndIf}
  !insertmacro RestartManager_StartSession $R0
  ${If} $R0 != ""
    !insertmacro RestartManager_RegisterFile $R0 "$INSTDIR\${MAINBINARYNAME}.exe"
    ${If} $0 = 0
      System::Call 'RSTRTMGR::RmGetList(p R0, *i .r1, *i .r2, p 0, *i .r3) i .r0'
      ${IfThen} $0 = ${ERROR_MORE_DATA} ${|} StrCpy $R4 1 ${|}
    ${EndIf}
    !insertmacro RestartManager_EndSession $R0
  ${EndIf}
FunctionEnd

Function SendPalgongQuit
  ${IfThen} $QuitSent = 1 ${|} Return ${|}
  StrCpy $QuitSent 1
  nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "--quit"
FunctionEnd

Function ClosePalgongWindow
  ${If} $R5 != 0
    System::Call 'user32::IsIconic(p R5) i.r0'
    ${If} $0 != 0
      System::Call 'user32::ShowWindowAsync(p R5, i ${SW_RESTORE}) i'
    ${EndIf}
    System::Call 'user32::SetForegroundWindow(p R5) i'
    nsis_tauri_utils::SemverCompare "1.0.2" $InstalledVersion
    Pop $0
    ${If} $0 = 1
    ${OrIf} $InstalledVersion == ""
      ; Older builds ignore --quit while visible. Use the caption close path.
      System::Call 'user32::PostMessageW(p R5, i ${WM_CLOSE}, p 0, p 0) i'
      Return
    ${EndIf}
  ${EndIf}
  Call SendPalgongQuit
FunctionEnd

Function PageClosePalgong
  ${IfThen} $PassiveMode = 1 ${|} Abort ${|}
  Call CheckPalgongRunning
  ${IfThen} $R4 = 0 ${|} Abort ${|}
  nsDialogs::Create 1018
  Pop $0
  ${IfThen} $0 == error ${|} Abort ${|}
  !insertmacro MUI_HEADER_TEXT "팔공PDF 업데이트" ""
  ${NSD_CreateLabel} 0 6u 100% 36u "팔공PDF를 닫고 업데이트합니다. 저장하지 않은 문서가 있으면 저장할지 물어봐요."
  Pop $CloseLabel
  StrCpy $CloseAttempts 0
  StrCpy $QuitSent 0
  StrCpy $0 "닫고 업데이트"
  Call SetActionButtons
  nsDialogs::Show
FunctionEnd

Function PageLeaveClosePalgong
  Call CheckPalgongRunning
  ${If} $R4 = 0
    ${NSD_KillTimer} PollPalgongExit
    Call ShowBackButton
    Return
  ${EndIf}
  ${If} $CloseAttempts = 0
    Call ClosePalgongWindow
  ${ElseIf} $R5 = 0
    StrCpy $QuitSent 0
    Call SendPalgongQuit
  ${Else}
    Abort
  ${EndIf}
  StrCpy $CloseAttempts 1
  GetDlgItem $0 $HWNDPARENT 1
  EnableWindow $0 0
  ${NSD_CreateTimer} PollPalgongExit 500
  Abort
FunctionEnd

Function PollPalgongExit
  Call CheckPalgongRunning
  ${If} $R4 = 0
    ${NSD_KillTimer} PollPalgongExit
    GetDlgItem $0 $HWNDPARENT 1
    EnableWindow $0 1
    System::Call 'user32::PostMessageW(p $HWNDPARENT, i ${WM_COMMAND}, p 1, p r0) i'
    Return
  ${EndIf}
  ${IfThen} $R5 = 0 ${|} Call SendPalgongQuit ${|}
  IntOp $CloseAttempts $CloseAttempts + 1
  ${If} $CloseAttempts > 10
    ${NSD_KillTimer} PollPalgongExit
    ${NSD_SetText} $CloseLabel "팔공PDF가 아직 켜져 있습니다. 닫은 뒤 [다시 시도]를 누르세요."
    StrCpy $0 "다시 시도"
    Call SetActionButtons
    GetDlgItem $0 $HWNDPARENT 1
    EnableWindow $0 1
  ${EndIf}
FunctionEnd

!macro RunIndexSvcElevated args
  ClearErrors
  StrCpy $8 "${args}"
  System::Call '*(i 60, i 0x440, p $HWNDPARENT, w "runas", w "$INSTDIR\PalgongIndexSvc.exe", w r8, w "$INSTDIR", i 0, p 0, p 0, p 0, p 0, i 0, p 0, p 0) p.r1'
  ${If} $1 P<> 0
    System::Call 'shell32::ShellExecuteExW(p r1) i.r0'
    ${If} $0 != 0
      System::Call '*$1(i, i, p, p, p, p, p, i, p, p, p, p, i, p, p.r3)'
      ${If} $3 P<> 0
        System::Call 'kernel32::WaitForSingleObject(p r3, i 30000)'
        System::Call 'kernel32::CloseHandle(p r3)'
      ${EndIf}
    ${EndIf}
    System::Free $1
  ${EndIf}
  ClearErrors
!macroend

Section Install
  ; The updater starts the installer and then exits. Wait for it to release its files.
  Call CheckPalgongRunning
  ${If} $PassiveMode = 1
    StrCpy $CloseAttempts 0
    ${DoWhile} $R4 = 1
      Sleep 500
      Call CheckPalgongRunning
      IntOp $CloseAttempts $CloseAttempts + 1
      ${IfThen} $CloseAttempts >= 20 ${|} ${ExitDo} ${|}
    ${Loop}
    ${If} $R4 = 1
      DetailPrint "팔공PDF가 아직 켜져 있습니다."
      SetErrorLevel 1
      Abort
    ${EndIf}
  ${EndIf}

  ; A silent run has no close page. A visible app must still confirm its own exit.
  ${If} $R4 = 1
  ${AndIf} $R5 = 0
    StrCpy $QuitSent 0
    Call SendPalgongQuit
    StrCpy $CloseAttempts 0
    ${DoWhile} $CloseAttempts < 10
      Sleep 500
      Call CheckPalgongRunning
      ${If} $R4 = 0
      ${OrIf} $R5 != 0
        ${ExitDo}
      ${EndIf}
      IntOp $CloseAttempts $CloseAttempts + 1
    ${Loop}
  ${EndIf}
  ${If} $R4 = 1
    MessageBox MB_ICONSTOP|MB_OK "팔공PDF가 아직 켜져 있습니다. 닫은 뒤 [다시 시도]를 누르세요." /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  SetOutPath $INSTDIR

  !ifmacrodef NSIS_HOOK_PREINSTALL
    !insertmacro NSIS_HOOK_PREINSTALL
  !endif

  ; Copy main executable
  File "${MAINBINARYSRCPATH}"

  ; Copy resources
  {{#each resources_dirs}}
    CreateDirectory "$INSTDIR\\{{this}}"
  {{/each}}
  {{#each resources}}
    File /a "/oname={{this.[1]}}" "{{no-escape @key}}"
  {{/each}}

  ; Copy external binaries
  {{#each binaries}}
    File /a "/oname={{this}}" "{{no-escape @key}}"
  {{/each}}

  ; Create file associations
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
       !insertmacro APP_ASSOCIATE "{{ext}}" "{{or association.name ext}}" "{{association-description association.description ext}}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0" "Open with ${PRODUCTNAME}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
    {{/each}}
  {{/each}}

  ; Register deep links
  {{#each deep_link_protocols as |protocol| ~}}
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "URL Protocol" ""
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "" "URL:${BUNDLEID} protocol"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  {{/each}}

  ; Create uninstaller
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; Save $INSTDIR in registry for future installations
  WriteRegStr SHCTX "${MANUPRODUCTKEY}" "" $INSTDIR

  !if "${INSTALLMODE}" == "both"
    ; Save install mode to be selected by default for the next installation such as updating
    ; or when uninstalling
    WriteRegStr SHCTX "${UNINSTKEY}" $MultiUser.InstallMode 1
  !endif

  ; Remove old main binary if it doesn't match new main binary name
  ReadRegStr $OldMainBinaryName SHCTX "${UNINSTKEY}" "MainBinaryName"
  ${If} $OldMainBinaryName != ""
  ${AndIf} $OldMainBinaryName != "${MAINBINARYNAME}.exe"
    Delete "$INSTDIR\$OldMainBinaryName"
  ${EndIf}

  ; Save current MAINBINARYNAME for future updates
  WriteRegStr SHCTX "${UNINSTKEY}" "MainBinaryName" "${MAINBINARYNAME}.exe"

  ; Registry information for add/remove programs
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "팔공 업무도구"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayIcon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr SHCTX "${UNINSTKEY}" "Publisher" "${MANUFACTURER}"
  WriteRegStr SHCTX "${UNINSTKEY}" "InstallLocation" "$\"$INSTDIR$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoModify" "1"
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoRepair" "1"

  ${GetSize} "$INSTDIR" "/M=uninstall.exe /S=0K /G=0" $0 $1 $2
  IntOp $0 $0 + ${ESTIMATEDSIZE}
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD SHCTX "${UNINSTKEY}" "EstimatedSize" "$0"

  !if "${HOMEPAGE}" != ""
    WriteRegStr SHCTX "${UNINSTKEY}" "URLInfoAbout" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "URLUpdateInfo" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "HelpLink" "${HOMEPAGE}"
  !endif

  ; [팔공 업무도구] 구성 요소: 화면에서 고르지 않았으면(업데이트 등) 지난 값, 처음이면 모두 켜짐
  ${If} $CompShown != 1
    Call ReadComponents
  ${EndIf}
  WriteRegDWORD SHCTX "${UNINSTKEY}" "CompPdf" $CompPdf
  WriteRegDWORD SHCTX "${UNINSTKEY}" "CompAuto" $CompAuto
  WriteRegDWORD SHCTX "${UNINSTKEY}" "CompFinder" $CompFinder
  WriteRegDWORD SHCTX "${UNINSTKEY}" "CompDesktop" $CompDesktop
  ${If} $CompShown = 1
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --components pdf=$CompPdf,auto=$CompAuto,finder=$CompFinder'
  ${EndIf}

  ${If} $CompPdf = 1
    ; Create start menu shortcut (AppUserModelID = kr.palgongpdf.app 포함)
    !insertmacro MUI_STARTMENU_WRITE_BEGIN Application
      Call CreateOrUpdateStartMenuShortcut
    !insertmacro MUI_STARTMENU_WRITE_END
    ${If} $CompDesktop = 1
      Call CreateOrUpdateDesktopShortcut
    ${Else}
      !insertmacro RemoveOwnDesktopShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
    ; [팔공PDF] 설치 후 PDF 연결 후보·기본 앱·탐색기 우클릭 메뉴를 등록한다.
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --register'
    WriteRegStr HKCU "Software\Classes\PalgongPDF.Document\DefaultIcon" "" "$\"$INSTDIR\pdf-doc.ico$\",0"
  ${Else}
    ; 팔공PDF를 빼고 설치: 바로가기·파일 연결·탐색기 메뉴를 치운다
    Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    !insertmacro RemoveOwnDesktopShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --unregister'
  ${EndIf}

  ${If} $CompFinder = 1
    Call CreateFinderShortcuts
  ${ElseIf} $CompShown = 1
    Delete "$SMPROGRAMS\팔공Finder.lnk"
    !insertmacro RemoveOwnDesktopShortcut "$DESKTOP\팔공Finder.lnk"
  ${EndIf}
  System::Call 'shell32::SHChangeNotify(i, i, p, p) v (0x08000000, 0, 0, 0)'

  !ifmacrodef NSIS_HOOK_POSTINSTALL
    !insertmacro NSIS_HOOK_POSTINSTALL
  !endif

  ; [팔공 업무도구] 일반 설치 끝에서 최신 버전이 있으면 조용히 받아 덮어쓴다(/S /UPDATE·/P·/S는 건너뜀).
  StrCpy $LatestInstalledVersion ""
  ${IfNot} ${Silent}
  ${AndIf} $CmdUpdate != 1
  ${AndIf} $PassiveMode != 1
    DetailPrint "최신 버전을 확인하는 중…"
    InitPluginsDir
    Delete "$PLUGINSDIR\latest-status.txt"
    CopyFiles /SILENT "$INSTDIR\${MAINBINARYNAME}.exe" "$PLUGINSDIR\${MAINBINARYNAME}.exe"
    StrCpy $LatestStatusShown 0
    System::Call '*(i 68, p 0, p 0, p 0, i 0, i 0, i 0, i 0, i 0, i 0, i 0, i 0, &i2 0, &i2 0, p 0, p 0, p 0, p 0) p.r1'
    System::Call '*(p 0, p 0, i 0, i 0) p.r2'
    StrCpy $8 '"$PLUGINSDIR\${MAINBINARYNAME}.exe" --install-latest --status-file "$PLUGINSDIR\latest-status.txt"'
    StrCpy $9 "$INSTDIR"
    System::Call 'kernel32::CreateProcessW(p 0, w r8, p 0, p 0, i 0, i 0x08000000, p 0, w r9, p r1, p r2) i.r0'
    ${If} $0 != 0
      System::Call '*$2(p.r3, p.r4, i, i)'
      System::Call 'kernel32::CloseHandle(p r4)'
      StrCpy $R0 0
      ${Do}
        System::Call 'kernel32::WaitForSingleObject(p r3, i 250) i.r5'
        ${If} $LatestStatusShown = 0
        ${AndIf} ${FileExists} "$PLUGINSDIR\latest-status.txt"
          FileOpen $6 "$PLUGINSDIR\latest-status.txt" r
          FileRead $6 $7
          FileClose $6
          ${If} $7 == "downloading"
            StrCpy $LatestStatusShown 1
            DetailPrint "최신 버전을 받는 중…"
          ${EndIf}
        ${EndIf}
        ${IfThen} $5 = 0 ${|} ${ExitDo} ${|}
        IntOp $R0 $R0 + 1
        ${IfThen} $R0 >= 360 ${|} ${ExitDo} ${|}
      ${Loop}
      ${If} $5 != 0
        System::Call 'kernel32::TerminateProcess(p r3, i 1)'
        StrCpy $6 0
      ${Else}
        System::Call 'kernel32::GetExitCodeProcess(p r3, *i.r6)'
      ${EndIf}
      System::Call 'kernel32::CloseHandle(p r3)'
      ${If} $6 = 10
        ReadRegStr $LatestInstalledVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
        ${If} $LatestInstalledVersion == ""
        ${AndIf} ${FileExists} "$PLUGINSDIR\latest-status.txt"
          FileOpen $6 "$PLUGINSDIR\latest-status.txt" r
          FileRead $6 $7
          FileClose $6
          StrCpy $0 $7 10
          ${If} $0 == "installed:"
            StrCpy $LatestInstalledVersion $7 "" 10
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
    System::Free $1
    System::Free $2
    Delete "$PLUGINSDIR\latest-status.txt"
    Delete "$PLUGINSDIR\${MAINBINARYNAME}.exe"
  ${EndIf}

  ${If} $LatestInstalledVersion == ""
    ; [팔공 업무도구] 일반 설치·조용한 업데이트(`/S /UPDATE` 포함) 모두 팔공Finder가 켜져 있으면 빠른 색인을 늘 설치/갱신한다.
    ${If} $CompFinder = 1
    ${AndIf} ${FileExists} "$INSTDIR\PalgongIndexSvc.exe"
      ReadRegStr $0 HKLM "SYSTEM\CurrentControlSet\Services\PalgongIndexSvc" "ImagePath"
      SetRegView 64
      ReadRegStr $1 HKLM "Software\PalgongIndexSvc" "Version"
      SetRegView lastused
      StrCpy $2 0
      ${If} $0 == ""
      ${OrIf} $1 == ""
        StrCpy $2 1
      ${Else}
        nsis_tauri_utils::SemverCompare "${VERSION}" "$1"
        Pop $3
        ${If} $3 = 1
          StrCpy $2 1
        ${EndIf}
      ${EndIf}
      ${If} $2 = 1
        !insertmacro RunIndexSvcElevated "--install"
      ${EndIf}
    ${EndIf}
    nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "--background --after-install"
  ${EndIf}

  ; Auto close this page for passive mode
  ${If} $PassiveMode = 1
    SetAutoClose true
  ${EndIf}
SectionEnd

Function .onInstSuccess
  ; Check for `/R` flag only in silent and passive installers because
  ; GUI installer has a toggle for the user to (re)start the app
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    ${GetOptions} $CMDLINE "/R" $R0
    ${IfNot} ${Errors}
      ${GetOptions} $CMDLINE "/ARGS" $R0
      ${IfThen} ${Errors} ${|} StrCpy $R0 "" ${|}
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "$R0"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function un.onInit
  !insertmacro SetContext

  !if "${INSTALLMODE}" == "both"
    !insertmacro MULTIUSER_UNINIT
  !else if "${INSTALLMODE}" == "currentUser"
    ReadRegStr $0 HKLM "${MANUPRODUCTKEY}" ""
    ${If} $0 == "$INSTDIR"
      ReadRegStr $0 HKLM "${UNINSTKEY}" "UninstallString"
      ${If} $0 != ""
        System::Call 'shell32::IsUserAnAdmin() i.r0'
        ${If} $0 = 0
          ${GetParameters} $0
          ClearErrors
          ExecShell "runas" "$INSTDIR\uninstall.exe" "$0" SW_SHOWNORMAL
          ${IfThen} ${Errors} ${|} SetErrorLevel 1 ${|}
          Quit
        ${EndIf}
        SetShellVarContext all
      ${EndIf}
    ${EndIf}
  !endif

  !insertmacro MUI_UNGETLANGUAGE

  ${GetOptions} $CMDLINE "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ${GetOptions} $CMDLINE "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
    StrCpy $CmdUpdate 1
  ${EndIf}
FunctionEnd

Section Uninstall

  !ifmacrodef NSIS_HOOK_PREUNINSTALL
    !insertmacro NSIS_HOOK_PREUNINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  ; [팔공PDF] 제거 전 파일 형식 연결·우클릭 메뉴 등록을 해제한다.
  ${If} $UpdateMode <> 1
  ${AndIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --unregister'
  ${EndIf}

  ; [팔공 업무도구] 앱 데이터 삭제 시 location.json이 가리키는 옮긴 색인 폴더의 Finder 파일도 정리.
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
  ${AndIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --cleanup-finder-data'
  ${EndIf}

  ; [팔공 업무도구] 빠른 색인 서비스가 설치돼 있으면 제거(거절 시 오류 없이 통과).
  ${If} $UpdateMode <> 1
  ${AndIf} ${FileExists} "$INSTDIR\PalgongIndexSvc.exe"
    ReadRegStr $0 HKLM "SYSTEM\CurrentControlSet\Services\PalgongIndexSvc" "ImagePath"
    ${If} $0 != ""
      !insertmacro RunIndexSvcElevated "--uninstall"
    ${EndIf}
  ${EndIf}

  ; Delete the app directory and its content from disk
  ; Copy main executable
  Delete "$INSTDIR\${MAINBINARYNAME}.exe"

  ; Delete resources
  {{#each resources}}
    Delete "$INSTDIR\\{{this.[1]}}"
  {{/each}}

  ; Delete external binaries
  {{#each binaries}}
    Delete "$INSTDIR\\{{this}}"
  {{/each}}

  ; Delete app associations
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
      !insertmacro APP_UNASSOCIATE "{{ext}}" "{{or association.name ext}}"
    {{/each}}
  {{/each}}

  ; Delete deep links
  {{#each deep_link_protocols as |protocol| ~}}
    ReadRegStr $R7 SHCTX "Software\Classes\\{{protocol}}\shell\open\command" ""
    ${If} $R7 == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      DeleteRegKey SHCTX "Software\Classes\\{{protocol}}"
    ${EndIf}
  {{/each}}


  ; Delete uninstaller
  Delete "$INSTDIR\uninstall.exe"

  {{#each resources_ancestors}}
  RMDir /REBOOTOK "$INSTDIR\\{{this}}"
  {{/each}}
  RMDir "$INSTDIR"

  ; Remove shortcuts if not updating
  ${If} $UpdateMode <> 1
    !insertmacro DeleteAppUserModelId

    ; Remove start menu shortcut
    !insertmacro MUI_STARTMENU_GETFOLDER Application $AppStartMenuFolder
    !insertmacro IsShortcutTarget "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      RMDir "$SMPROGRAMS\$AppStartMenuFolder"
    ${EndIf}
    !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}

    ; [팔공 업무도구] 팔공Finder 바로가기
    !insertmacro UnpinShortcut "$SMPROGRAMS\팔공Finder.lnk"
    Delete "$SMPROGRAMS\팔공Finder.lnk"
    !insertmacro UnpinShortcut "$DESKTOP\팔공Finder.lnk"
    Delete "$DESKTOP\팔공Finder.lnk"

    ; Remove desktop shortcuts
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}

  ; Remove registry information for add/remove programs
  !if "${INSTALLMODE}" == "both"
    DeleteRegKey SHCTX "${UNINSTKEY}"
  !else if "${INSTALLMODE}" == "perMachine"
    DeleteRegKey HKLM "${UNINSTKEY}"
  !else
    DeleteRegKey HKCU "${UNINSTKEY}"
  !endif

  ; Remove the PalgongPDF autostart entry on uninstall.
  ; This ensures the program does not launch automatically after uninstallation if it exists.
  ; If it doesn't exist, it does nothing.
  ; We do this when not updating (to preserve the registry value on updates)
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "PalgongPDF"
  ${EndIf}

  ; Delete app data if the checkbox is selected
  ; and if not updating
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    ; Clear the install location $INSTDIR from registry
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"

    ; Clear the install language from registry
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"

    SetShellVarContext current
    RmDir /r "$APPDATA\${BUNDLEID}"
    RmDir /r "$LOCALAPPDATA\${BUNDLEID}"
    Delete "$LOCALAPPDATA\PalgongPDF\onpdf-state.json"
    Delete "$LOCALAPPDATA\PalgongPDF\resident.log"
    Delete "$LOCALAPPDATA\PalgongPDF\.onpdf-migration-lock"
    RMDir /r "$LOCALAPPDATA\PalgongPDF\stamps"
    RMDir /r "$LOCALAPPDATA\PalgongPDF\recovery"
    RMDir /r "$LOCALAPPDATA\PalgongPDF\gwannae"
    RMDir /r "$LOCALAPPDATA\PalgongPDF\finder"
    RMDir /r "$LOCALAPPDATA\PalgongPDF\migrated-from-ONpdf"
    RMDir "$LOCALAPPDATA\PalgongPDF"
    DeleteRegKey HKCU "Software\PalgongPDF\Migration"
    DeleteRegKey /ifempty HKCU "Software\PalgongPDF"
  ${EndIf}

  !ifmacrodef NSIS_HOOK_POSTUNINSTALL
    !insertmacro NSIS_HOOK_POSTUNINSTALL
  !endif

  ; Auto close if passive mode or updating
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    SetAutoClose true
  ${EndIf}
SectionEnd

Function RestorePreviousInstallLocation
  ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" ""
  StrCmp $4 "" +2 0
    StrCpy $INSTDIR $4
FunctionEnd

Function SkipIfInstalledOrPassive
  ${If} $InstalledPath != ""
  ${OrIf} $PassiveMode = 1
    Abort
  ${EndIf}
FunctionEnd

Function Skip
  Abort
FunctionEnd

Function SkipIfPassive
  ${IfThen} $PassiveMode = 1  ${|} Abort ${|}
FunctionEnd
Function un.SkipIfPassive
  ${IfThen} $PassiveMode = 1  ${|} Abort ${|}
FunctionEnd

Function CreateOrUpdateStartMenuShortcut
  ; We used to use product name as MAINBINARYNAME
  ; migrate old shortcuts to target the new MAINBINARYNAME
  StrCpy $R0 0

  !insertmacro IsShortcutTarget "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\$OldMainBinaryName"
  Pop $0
  ${If} $0 = 1
    !insertmacro SetShortcutTarget "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    StrCpy $R0 1
  ${EndIf}

  !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\$OldMainBinaryName"
  Pop $0
  ${If} $0 = 1
    !insertmacro SetShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    StrCpy $R0 1
  ${EndIf}

  ${If} $R0 = 1
    Return
  ${EndIf}

  ${If} $NoShortcutMode = 1
    Return
  ${EndIf}

  !if "${STARTMENUFOLDER}" != ""
    CreateDirectory "$SMPROGRAMS\$AppStartMenuFolder"
    CreateShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
  !else
    CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
  !endif
FunctionEnd

Function CreateOrUpdateDesktopShortcut
  ; We used to use product name as MAINBINARYNAME
  ; migrate old shortcuts to target the new MAINBINARYNAME
  !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\$OldMainBinaryName"
  Pop $0
  ${If} $0 = 1
    !insertmacro SetShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Return
  ${EndIf}

  ${If} $NoShortcutMode = 1
    Return
  ${EndIf}
  ${If} $CompDesktop != 1
    Return
  ${EndIf}

  CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
FunctionEnd
