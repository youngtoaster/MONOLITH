; Inno Setup 6 script for MONOLITH DAW standalone Windows installer
; Build via:
;   ISCC.exe "/DMyAppReleaseDir=%LOCALAPPDATA%\monolith-target\release" monolith.iss

#define MyAppVersion "3.3.59"
#define MyAppPublisher "Monolith Audio"
#define MyAppURL "https://github.com/youngtoaster/MONOLITH"
#define MyAppName "MONOLITH"
#ifdef MonolithAndroidPreview
  #define MyAppExeName "Monolith Preview.exe"
  #define MyAppGroup "MONOLITH Preview"
#else
  #define MyAppExeName "Monolith.exe"
  #define MyAppGroup "MONOLITH"
#endif

#ifndef MyAppReleaseDir
  #define MyAppReleaseDir "..\target\release"
#endif

[Setup]
#ifdef MonolithAndroidPreview
AppId={{2C5B9E1E-9A41-4FE0-A0E8-0C90057A591B}
#else
AppId={{D9C8F5C4-4A72-4E81-9F60-8C12E5B74002}
#endif
AppName={#MyAppName}
AppVersion={#MyAppVersion}
#ifdef MonolithAndroidPreview
AppVerName={#MyAppName} {#MyAppVersion} (Android Test Preview)
#else
AppVerName={#MyAppName} {#MyAppVersion}
#endif
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}
#ifdef MonolithAndroidPreview
DefaultDirName={localappdata}\Programs\MONOLITH Preview
#else
DefaultDirName={autopf}\MONOLITH
#endif
DefaultGroupName={#MyAppGroup}
AllowNoIcons=yes
LicenseFile=
OutputDir=..\..\release
#ifdef MonolithAndroidPreview
OutputBaseFilename=Monolith-Setup-{#MyAppVersion}-android-preview.1-windows
#else
OutputBaseFilename=Monolith-Setup-{#MyAppVersion}
#endif
SetupIconFile=..\icons\icon.ico
WizardImageFile=wizard-large.bmp
WizardSmallImageFile=wizard-small.bmp
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
; Close only Monolith executable/DLL locks on in-place upgrade without removing user data.
#ifdef MonolithAndroidPreview
CloseApplications=no
#else
CloseApplications=yes
CloseApplicationsFilter=Monolith.exe,WebView2Loader.dll
#endif
RestartApplications=no
UninstallDisplayIcon={app}\{#MyAppExeName}
VersionInfoVersion={#MyAppVersion}.0

#ifdef MonolithAndroidPreview
ChangesAssociations=no
#else
ChangesAssociations=yes
#endif

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

#ifndef MonolithAndroidPreview
[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"
#endif

[Files]
Source: "{#MyAppReleaseDir}\monolith-logic-reader.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#MyAppReleaseDir}\logic-reader-source.tar.gz"; DestDir: "{app}\licenses"; Flags: ignoreversion
; NOTE: Never add [InstallDelete] or [UninstallDelete] directives targeting user data,
; %APPDATA%\com.monolith.daw, %LOCALAPPDATA%, Documents\Monolith Projects, or user folders.
Source: "{#MyAppReleaseDir}\monolith-daw.exe"; DestDir: "{app}"; DestName: "{#MyAppExeName}"; Flags: ignoreversion
Source: "{#MyAppReleaseDir}\WebView2Loader.dll"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist

#ifndef MonolithAndroidPreview
[Registry]
Root: HKA; Subkey: "Software\Classes\.monolith"; ValueType: string; ValueName: ""; ValueData: "Monolith.Project"; Flags: createvalueifdoesntexist uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\.monolith\OpenWithProgids"; ValueType: string; ValueName: "Monolith.Project"; ValueData: ""; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\Monolith.Project"; ValueType: string; ValueName: ""; ValueData: "MONOLITH project"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\Monolith.Project\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\{#MyAppExeName},0"
Root: HKA; Subkey: "Software\Classes\Monolith.Project\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#MyAppExeName}"" ""%1"""
Root: HKA; Subkey: "Software\Classes\.logicx"; ValueType: string; ValueName: ""; ValueData: "Monolith.LogicProject"; Flags: createvalueifdoesntexist uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\.logicx\OpenWithProgids"; ValueType: string; ValueName: "Monolith.LogicProject"; ValueData: ""; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\Monolith.LogicProject"; ValueType: string; ValueName: ""; ValueData: "Logic Pro project"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\Monolith.LogicProject\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\{#MyAppExeName},0"
Root: HKA; Subkey: "Software\Classes\Monolith.LogicProject\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#MyAppExeName}"" ""%1"""
Root: HKA; Subkey: "Software\Classes\Directory\shell\MonolithLogic"; ValueType: string; ValueName: ""; ValueData: "Import into MONOLITH"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\Directory\shell\MonolithLogic"; ValueType: string; ValueName: "AppliesTo"; ValueData: "System.FileName:~="".logicx"""
Root: HKA; Subkey: "Software\Classes\Directory\shell\MonolithLogic\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#MyAppExeName}"" ""%1"""

#endif

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\{cm:UninstallProgram,{#MyAppName}}"; Filename: "{uninstallexe}"
; Keep the identically named stable desktop shortcut isolated.
#ifndef MonolithAndroidPreview
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon
#endif

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent
