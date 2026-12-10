; Inno Setup 6 script for MONOLITH DAW standalone Windows installer
; Build via:
;   ISCC.exe "/DMyAppReleaseDir=%LOCALAPPDATA%\monolith-target\release" monolith.iss

#define MyAppName "MONOLITH"
#define MyAppVersion "2.23.2"
#define MyAppPublisher "Monolith Audio"
#define MyAppURL "https://github.com/youngtoaster/MONOLITH"
#define MyAppExeName "Monolith.exe"

#ifndef MyAppReleaseDir
  #define MyAppReleaseDir "..\target\release"
#endif

[Setup]
AppId={{D9C8F5C4-4A72-4E81-9F60-8C12E5B74002}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}
DefaultDirName={autopf}\MONOLITH
DefaultGroupName={#MyAppName}
AllowNoIcons=yes
LicenseFile=
OutputDir=..\..\release
OutputBaseFilename=Monolith-Setup-{#MyAppVersion}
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
CloseApplications=yes
CloseApplicationsFilter=Monolith.exe,WebView2Loader.dll
RestartApplications=no
UninstallDisplayIcon={app}\{#MyAppExeName}
VersionInfoVersion={#MyAppVersion}.0

ChangesAssociations=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#MyAppReleaseDir}\monolith-logic-reader.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#MyAppReleaseDir}\logic-reader-source.tar.gz"; DestDir: "{app}\licenses"; Flags: ignoreversion
; NOTE: Never add [InstallDelete] or [UninstallDelete] directives targeting user data,
; %APPDATA%\com.monolith.daw, %LOCALAPPDATA%, Documents\Monolith Projects, or user folders.
Source: "{#MyAppReleaseDir}\monolith-daw.exe"; DestDir: "{app}"; DestName: "{#MyAppExeName}"; Flags: ignoreversion
Source: "{#MyAppReleaseDir}\WebView2Loader.dll"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist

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

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\{cm:UninstallProgram,{#MyAppName}}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent
