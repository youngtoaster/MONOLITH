; Inno Setup 6 script for MONOLITH DAW standalone Windows installer
; Build via:
;   ISCC.exe "/DMyAppExeSource=%LOCALAPPDATA%\monolith-target\release\monolith-daw.exe" monolith.iss

#define MyAppName "MONOLITH"
#define MyAppVersion "2.0.1"
#define MyAppPublisher "Monolith Audio"
#define MyAppURL "https://github.com/youngtoaster/MONOLITH"
#define MyAppExeName "Monolith.exe"

#ifndef MyAppExeSource
  #define MyAppExeSource "..\target\release\monolith-daw.exe"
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
UninstallDisplayIcon={app}\{#MyAppExeName}
VersionInfoVersion={#MyAppVersion}.0

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#MyAppExeSource}"; DestDir: "{app}"; DestName: "{#MyAppExeName}"; Flags: ignoreversion

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\{cm:UninstallProgram,{#MyAppName}}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent
