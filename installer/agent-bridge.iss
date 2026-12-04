; Agent Bridge per-user installer (Inno Setup 6).
;
; Build it with installer\build.ps1, which defines AppVersion and StageDir and
; passes the output directory to ISCC. The uninstaller intentionally leaves
; %APPDATA%\agent-bridge (configuration, tasks, sessions, approvals) and
; %APPDATA%\AgentBridgeTray (tray settings) untouched.

#ifndef AppVersion
#define AppVersion "0.8.0"
#endif

#ifndef StageDir
#define StageDir "..\build\installer\staging"
#endif

[Setup]
AppId={{3C9B1F62-7D84-4E3A-9A61-2F5B8C4D7E10}
AppName=Agent Bridge
AppVersion={#AppVersion}
AppVerName=Agent Bridge {#AppVersion}
AppPublisher=Agent Bridge contributors
DefaultDirName={localappdata}\Programs\Agent Bridge
DefaultGroupName=Agent Bridge
DisableProgramGroupPage=yes
AllowNoIcons=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
OutputDir=..\build\installer
OutputBaseFilename=AgentBridgeSetup-{#AppVersion}-x64
SetupIconFile=..\desktop\windows-tray\app.ico
UninstallDisplayIcon={app}\AgentBridgeTray.exe
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
CloseApplicationsFilter=AgentBridgeTray.exe
RestartApplications=no
VersionInfoVersion={#AppVersion}.0
VersionInfoProductVersion={#AppVersion}
VersionInfoProductName=Agent Bridge
VersionInfoDescription=Agent Bridge Setup

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: checkedonce

[Files]
Source: "{#StageDir}\AgentBridgeTray.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\AgentBridgeTray.exe.config"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\app.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\agb.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\bridge\*"; DestDir: "{app}\bridge"; Flags: ignoreversion recursesubdirs createallsubdirs

[Registry]
; Remove only the "Start at login" Run value written by the tray, in both
; registry views. User data under %APPDATA% is intentionally preserved.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "AgentBridgeTray"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "AgentBridgeTray"; Flags: uninsdeletevalue 64bit

[Icons]
Name: "{autoprograms}\Agent Bridge\Agent Bridge"; Filename: "{app}\AgentBridgeTray.exe"; Parameters: "--open-ui"; WorkingDir: "{app}"
Name: "{autodesktop}\Agent Bridge"; Filename: "{app}\AgentBridgeTray.exe"; Parameters: "--open-ui"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\AgentBridgeTray.exe"; Parameters: "--open-ui"; WorkingDir: "{app}"; Description: "{cm:LaunchProgram,Agent Bridge}"; Flags: nowait postinstall skipifsilent

[Code]
function ConfigFilePath(): String;
var
  Home: String;
  LastChar: String;
begin
  Home := Trim(GetEnv('AGENT_BRIDGE_HOME'));
  if Home <> '' then
  begin
    Home := ExpandConstant(Home);
    LastChar := Copy(Home, Length(Home), 1);
    if (LastChar = '\') or (LastChar = '/') then
      Result := Home + 'config.json'
    else
      Result := Home + '\config.json';
  end
  else
    Result := ExpandConstant('{userappdata}\agent-bridge\config.json');
end;

procedure InitializeConfig();
var
  ConfigPath: String;
  NodePath: String;
  EntryPath: String;
  BridgeDirectory: String;
  Parameters: String;
  ResultCode: Integer;
begin
  ConfigPath := ConfigFilePath();
  if FileExists(ConfigPath) then
    exit;

  NodePath := ExpandConstant('{app}\bridge\node.exe');
  EntryPath := ExpandConstant('{app}\bridge\dist\index.js');
  BridgeDirectory := ExpandConstant('{app}\bridge');

  if (not FileExists(NodePath)) or (not FileExists(EntryPath)) then
  begin
    MsgBox(
      'Agent Bridge could not initialize its configuration because the bundled Node.js runtime or bridge entry point is missing. Reinstall Agent Bridge and try again.',
      mbError,
      MB_OK);
    exit;
  end;

  Parameters := '"' + EntryPath + '" init';
  ResultCode := -1;
  if not Exec(NodePath, Parameters, BridgeDirectory, SW_HIDE, ewWaitUntilTerminated, ResultCode) then
  begin
    MsgBox(
      'Agent Bridge could not start its bundled Node.js runtime to initialize the configuration. Run "agb init" from the installation folder to finish setup.',
      mbError,
      MB_OK);
    exit;
  end;

  if ResultCode <> 0 then
  begin
    MsgBox(
      'Agent Bridge could not initialize its configuration automatically (exit code ' + IntToStr(ResultCode) + '). Run "agb init" from the installation folder to finish setup.',
      mbError,
      MB_OK);
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
    InitializeConfig();
end;
