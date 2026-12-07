[CmdletBinding()]
param(
    [string]$NodeExePath,
    [string]$TunnelClientExePath,
    [string]$CloudflaredExePath,
    [string]$NodeVersion = "22.19.0",
    [string]$TunnelClientVersion = "v0.0.22",
    [string]$NodeLicensePath,
    [string]$TunnelClientLicensePath,
    [string]$AppVersion = "0.8.1",
    [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Write-Step {
    param([string]$Message)
    Write-Host ""
    Write-Host "==> $Message"
}

function Assert-File {
    param([string]$Path, [string]$Description)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "$Description was not found at '$Path'."
    }
}

function Invoke-External {
    param(
        [string]$FilePath,
        [string[]]$Arguments,
        [string]$WorkingDirectory
    )

    Push-Location -LiteralPath $WorkingDirectory
    try {
        & $FilePath @Arguments
        if ($LASTEXITCODE -ne 0) {
            throw "'$FilePath $($Arguments -join ' ')' failed with exit code $LASTEXITCODE."
        }
    }
    finally {
        Pop-Location
    }
}

function New-UniqueDirectory {
    param([string]$Path)

    $candidate = $Path
    $index = 1
    while (Test-Path -LiteralPath $candidate) {
        $candidate = "$Path-$index"
        $index++
    }

    New-Item -ItemType Directory -Path $candidate -Force | Out-Null
    return (Resolve-Path -LiteralPath $candidate).Path
}

function Copy-TreeWithoutMaps {
    param([string]$Source, [string]$Destination)

    $sourceRoot = (Resolve-Path -LiteralPath $Source).Path
    Get-ChildItem -LiteralPath $sourceRoot -Recurse -File |
        Where-Object { $_.Extension -ne ".map" } |
        ForEach-Object {
            $relative = $_.FullName.Substring($sourceRoot.Length)
            if ($relative.StartsWith("\") -or $relative.StartsWith("/")) {
                $relative = $relative.Substring(1)
            }

            $target = Join-Path $Destination $relative
            $parent = Split-Path -Parent $target
            if (-not (Test-Path -LiteralPath $parent)) {
                New-Item -ItemType Directory -Path $parent -Force | Out-Null
            }

            Copy-Item -LiteralPath $_.FullName -Destination $target -Force
        }
}

function Invoke-Download {
    param([string]$Uri, [string]$Destination)

    Write-Host "Downloading $Uri"
    try {
        Invoke-WebRequest -Uri $Uri -OutFile $Destination -UseBasicParsing -ErrorAction Stop
    }
    catch {
        throw "Failed to download '$Uri'. Use the local binary/license parameters for an offline build. $($_.Exception.Message)"
    }
}

function Get-Sha256 {
    param([string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-ExpectedSha256 {
    param([string]$SumsPath, [string]$FileName)

    foreach ($line in Get-Content -LiteralPath $SumsPath) {
        $trimmed = $line.Trim()
        if ($trimmed -match '^([0-9A-Fa-f]{64})\s+\*?(.+)$') {
            $candidate = $matches[2].Trim()
            if ($candidate -eq $FileName) {
                return $matches[1].ToLowerInvariant()
            }
        }
    }

    throw "A SHA-256 entry for '$FileName' was not found in '$SumsPath'."
}

function Assert-Sha256 {
    param([string]$Path, [string]$Expected, [string]$Uri)

    $actual = Get-Sha256 -Path $Path
    if ($actual -ne $Expected) {
        throw "SHA-256 verification failed for '$Uri'. Expected $Expected but got $actual."
    }

    Write-Host "Verified SHA-256 $actual"
}

function Extract-ZipEntry {
    param($Entry, [string]$Destination)

    $input = $Entry.Open()
    try {
        $output = [System.IO.File]::Create($Destination)
        try {
            $input.CopyTo($output)
        }
        finally {
            $output.Dispose()
        }
    }
    finally {
        $input.Dispose()
    }
}

function Assert-ExecutableVersion {
    param([string]$FilePath, [string]$Label)

    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) {
        throw "$Label was not found at '$FilePath'."
    }

    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = $FilePath
    $startInfo.Arguments = "--version"
    $startInfo.WorkingDirectory = Split-Path -Parent $FilePath
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true

    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $startInfo
    try {
        if (-not $process.Start()) {
            throw "$Label could not be started with '--version'."
        }

        if (-not $process.WaitForExit(30000)) {
            try {
                $process.Kill()
            }
            catch {
                # Best effort; the timeout below is the actionable failure.
            }

            throw "$Label did not exit within 30 seconds while running '--version'."
        }

        $stdout = $process.StandardOutput.ReadToEnd().Trim()
        $stderr = $process.StandardError.ReadToEnd().Trim()
        if ($process.ExitCode -ne 0) {
            $detail = (($stderr + " " + $stdout).Trim())
            if ($detail.Length -gt 500) {
                $detail = $detail.Substring(0, 500)
            }

            throw "$Label '--version' failed with exit code $($process.ExitCode). $detail"
        }

        $version = $stdout
        if ($version.Length -eq 0) {
            $version = $stderr
        }

        Write-Host "$Label version check passed: $version"
    }
    finally {
        $process.Dispose()
    }
}

function Save-RawTunnelLicense {
    param(
        [string]$VersionTag,
        [string]$Destination,
        [string]$DownloadDirectory
    )

    $rawBaseUrl = "https://raw.githubusercontent.com/openai/tunnel-client/$VersionTag"
    foreach ($name in @("LICENSE", "LICENSE.md", "NOTICE")) {
        $uri = "$rawBaseUrl/$name"
        $temporaryPath = Join-Path $DownloadDirectory ("tunnel-client-license-" + $name)
        try {
            Invoke-WebRequest -Uri $uri -OutFile $temporaryPath -UseBasicParsing `
                -Headers @{ "User-Agent" = "agent-bridge-installer" } -TimeoutSec 30 -ErrorAction Stop |
                Out-Null
            if ((Get-Item -LiteralPath $temporaryPath).Length -gt 0) {
                Copy-Item -LiteralPath $temporaryPath -Destination $Destination -Force | Out-Null
                Write-Host "Staged the tunnel-client license from $uri"
                return $true
            }
        }
        catch {
            # Try the next upstream license filename.
        }
    }

    return $false
}

function Find-Iscc {
    $command = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($null -ne $command) {
        return $command.Source
    }

    $programFilesX86 = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFilesX86)
    $programFiles = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)
    $localAppData = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
    $candidates = @()
    if (-not [string]::IsNullOrWhiteSpace($programFilesX86)) {
        $candidates += Join-Path $programFilesX86 "Inno Setup 6\ISCC.exe"
    }

    if (-not [string]::IsNullOrWhiteSpace($programFiles)) {
        $candidates += Join-Path $programFiles "Inno Setup 6\ISCC.exe"
    }

    if (-not [string]::IsNullOrWhiteSpace($localAppData)) {
        $candidates += Join-Path $localAppData "Programs\Inno Setup 6\ISCC.exe"
    }

    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            return $candidate
        }
    }

    return $null
}

try {
    [Net.ServicePointManager]::SecurityProtocol =
        [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}
catch {
    # Older PowerShell hosts may not expose TLS 1.2 through this API.
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$trayDirectory = Join-Path $repoRoot "desktop\windows-tray"
$trayOutputDirectory = Join-Path $trayDirectory "bin\Release\net48"
$trayExe = Join-Path $trayOutputDirectory "AgentBridgeTray.exe"
$trayConfig = Join-Path $trayOutputDirectory "AgentBridgeTray.exe.config"
$trayIcon = Join-Path $trayDirectory "app.ico"
$distDirectory = Join-Path $repoRoot "dist"
$licenseFile = Join-Path $repoRoot "LICENSE"
$packageJson = Join-Path $repoRoot "package.json"
$bunLock = Join-Path $repoRoot "bun.lock"
$cliWrapper = Join-Path $PSScriptRoot "agb.cmd"
$issScript = Join-Path $PSScriptRoot "agent-bridge.iss"

if ($AppVersion -notmatch '^\d+\.\d+\.\d+$') {
    throw "AppVersion '$AppVersion' must have three numeric components (for example 0.8.0)."
}

$bunCommand = Get-Command bun -ErrorAction SilentlyContinue
if ($null -eq $bunCommand) {
    throw "bun was not found on PATH. Install Bun or add it to PATH before building the installer."
}

$bunExe = $bunCommand.Source

if (-not $SkipBuild) {
    Write-Step "Building the bridge and web UI"
    Invoke-External -FilePath $bunExe -Arguments @("run", "build") -WorkingDirectory $repoRoot

    Write-Step "Building the Windows tray"
    Invoke-External -FilePath $bunExe -Arguments @("run", "tray:build") -WorkingDirectory $repoRoot
}

Write-Step "Checking build outputs"
Assert-File -Path $trayExe -Description "The tray executable"
Assert-File -Path $trayConfig -Description "The tray configuration file"
Assert-File -Path $trayIcon -Description "The tray icon"
Assert-File -Path (Join-Path $distDirectory "index.js") -Description "The compiled bridge entry point"
Assert-File -Path (Join-Path $distDirectory "web\index.html") -Description "The compiled local web UI"
Assert-File -Path $licenseFile -Description "The repository LICENSE file"
Assert-File -Path $packageJson -Description "package.json"
Assert-File -Path $bunLock -Description "bun.lock"
Assert-File -Path $cliWrapper -Description "The agb.cmd wrapper"

$buildOutput = Join-Path $repoRoot "build\installer"
New-Item -ItemType Directory -Path $buildOutput -Force | Out-Null

$timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
$stage = New-UniqueDirectory -Path (Join-Path $buildOutput "staging-$timestamp")
$downloads = New-UniqueDirectory -Path (Join-Path $buildOutput "downloads-$timestamp")
$bridgeDirectory = Join-Path $stage "bridge"
New-Item -ItemType Directory -Path $bridgeDirectory -Force | Out-Null
Write-Host "Staging directory: $stage"
Write-Host "Download directory: $downloads"

Write-Step "Staging the tray and bridge payload"
Copy-Item -LiteralPath $trayExe -Destination (Join-Path $stage "AgentBridgeTray.exe")
Copy-Item -LiteralPath $trayConfig -Destination (Join-Path $stage "AgentBridgeTray.exe.config")
Copy-Item -LiteralPath $trayIcon -Destination (Join-Path $stage "app.ico")
Copy-Item -LiteralPath $cliWrapper -Destination (Join-Path $stage "agb.cmd")
Copy-Item -LiteralPath $licenseFile -Destination (Join-Path $stage "LICENSE")
Copy-TreeWithoutMaps -Source $distDirectory -Destination (Join-Path $bridgeDirectory "dist")
Copy-Item -LiteralPath $packageJson -Destination (Join-Path $bridgeDirectory "package.json")
Copy-Item -LiteralPath $bunLock -Destination (Join-Path $bridgeDirectory "bun.lock")

Write-Step "Staging Node.js"
$nodeBaseUrl = "https://nodejs.org/dist/v$NodeVersion"
$nodeSumsPath = Join-Path $downloads "node-SHASUMS256.txt"
$nodeDestination = Join-Path $bridgeDirectory "node.exe"
if (-not [string]::IsNullOrWhiteSpace($NodeExePath)) {
    Assert-File -Path $NodeExePath -Description "The Node.js executable"
    Copy-Item -LiteralPath $NodeExePath -Destination $nodeDestination -Force
    Write-Host "Copied Node.js from $NodeExePath"
}
else {
    $nodeUri = "$nodeBaseUrl/win-x64/node.exe"
    $nodeSumsUri = "$nodeBaseUrl/SHASUMS256.txt"
    $nodeDownload = Join-Path $downloads "node.exe"

    Invoke-Download -Uri $nodeUri -Destination $nodeDownload
    Invoke-Download -Uri $nodeSumsUri -Destination $nodeSumsPath
    $expectedNodeHash = Get-ExpectedSha256 -SumsPath $nodeSumsPath -FileName "win-x64/node.exe"
    Assert-Sha256 -Path $nodeDownload -Expected $expectedNodeHash -Uri $nodeUri
    Copy-Item -LiteralPath $nodeDownload -Destination $nodeDestination -Force
}

Add-Type -AssemblyName System.IO.Compression.FileSystem

$nodeLicenseDestination = Join-Path $bridgeDirectory "LICENSE.node.txt"
if (-not [string]::IsNullOrWhiteSpace($NodeLicensePath)) {
    Assert-File -Path $NodeLicensePath -Description "The Node.js license file"
    Copy-Item -LiteralPath $NodeLicensePath -Destination $nodeLicenseDestination -Force
}
else {
    # The standalone node.exe download has no LICENSE file. The official
    # win-x64 archive contains the matching Node.js license, so verify and
    # extract only that file from the archive.
    $nodeZipName = "node-v$NodeVersion-win-x64.zip"
    $nodeZipUri = "$nodeBaseUrl/$nodeZipName"
    $nodeZipPath = Join-Path $downloads $nodeZipName

    Invoke-Download -Uri $nodeZipUri -Destination $nodeZipPath
    if (-not (Test-Path -LiteralPath $nodeSumsPath -PathType Leaf)) {
        Invoke-Download -Uri "$nodeBaseUrl/SHASUMS256.txt" -Destination $nodeSumsPath
    }

    $expectedNodeZipHash = Get-ExpectedSha256 -SumsPath $nodeSumsPath -FileName $nodeZipName
    Assert-Sha256 -Path $nodeZipPath -Expected $expectedNodeZipHash -Uri $nodeZipUri

    $archive = [System.IO.Compression.ZipFile]::OpenRead($nodeZipPath)
    try {
        $licenseEntry = $archive.Entries |
            Where-Object {
                $_.Length -gt 0 -and ($_.Name -ieq "LICENSE" -or $_.Name -ieq "LICENSE.txt")
            } |
            Select-Object -First 1
        if ($null -eq $licenseEntry) {
            throw "The Node.js archive '$nodeZipName' does not contain a LICENSE file. Re-run with -NodeLicensePath pointing to a local copy."
        }

        Extract-ZipEntry -Entry $licenseEntry -Destination $nodeLicenseDestination
        Write-Host "Extracted the Node.js license from $nodeZipName"
    }
    finally {
        $archive.Dispose()
    }
}

Write-Step "Staging tunnel-client"
$tunnelDestination = Join-Path $bridgeDirectory "tunnel-client.exe"
$cloudflaredDestination = Join-Path $bridgeDirectory "cloudflared.exe"
$tunnelLicenseDestination = Join-Path $bridgeDirectory "LICENSE.tunnel-client.txt"
$releaseBaseUrl = "https://github.com/openai/tunnel-client/releases/download/$TunnelClientVersion"
$tunnelAssetName = "tunnel-client-$TunnelClientVersion-windows-amd64.zip"
$tunnelZip = Join-Path $downloads $tunnelAssetName
$tunnelSums = Join-Path $downloads "tunnel-client-SHA256SUMS.txt"

$needTunnelArchive = [string]::IsNullOrWhiteSpace($TunnelClientExePath)

if ($needTunnelArchive) {
    Invoke-Download -Uri "$releaseBaseUrl/$tunnelAssetName" -Destination $tunnelZip
    Invoke-Download -Uri "$releaseBaseUrl/SHA256SUMS.txt" -Destination $tunnelSums
    $expectedTunnelHash = Get-ExpectedSha256 -SumsPath $tunnelSums -FileName $tunnelAssetName
    Assert-Sha256 -Path $tunnelZip -Expected $expectedTunnelHash -Uri "$releaseBaseUrl/$tunnelAssetName"
}
else {
    Write-Host "Skipping the tunnel-client download because a local executable was supplied."
}

if (-not [string]::IsNullOrWhiteSpace($TunnelClientExePath)) {
    Assert-File -Path $TunnelClientExePath -Description "The tunnel-client executable"
    Copy-Item -LiteralPath $TunnelClientExePath -Destination $tunnelDestination -Force
    Write-Host "Copied tunnel-client from $TunnelClientExePath"
}
else {
    $archive = [System.IO.Compression.ZipFile]::OpenRead($tunnelZip)
    try {
        $entry = $archive.Entries |
            Where-Object { $_.Name -ieq "tunnel-client.exe" } |
            Select-Object -First 1
        if ($null -eq $entry) {
            throw "The archive '$tunnelZip' does not contain tunnel-client.exe."
        }

        Extract-ZipEntry -Entry $entry -Destination $tunnelDestination
        Write-Host "Extracted tunnel-client.exe from $tunnelAssetName"
    }
    finally {
        $archive.Dispose()
    }
}

Write-Step "Staging cloudflared companion"
if (-not [string]::IsNullOrWhiteSpace($CloudflaredExePath)) {
    Assert-File -Path $CloudflaredExePath -Description "The cloudflared executable"
    Copy-Item -LiteralPath $CloudflaredExePath -Destination $cloudflaredDestination -Force
    Write-Host "Copied cloudflared from $CloudflaredExePath"
}
elseif (-not [string]::IsNullOrWhiteSpace($TunnelClientExePath)) {
    $siblingCloudflared = Join-Path (Split-Path -Parent $TunnelClientExePath) "cloudflared.exe"
    if (-not (Test-Path -LiteralPath $siblingCloudflared -PathType Leaf)) {
        throw "cloudflared.exe was not found beside the supplied tunnel-client. Pass -CloudflaredExePath with the official companion."
    }
    Copy-Item -LiteralPath $siblingCloudflared -Destination $cloudflaredDestination -Force
    Write-Host "Copied cloudflared from $siblingCloudflared"
}
else {
    $archive = [System.IO.Compression.ZipFile]::OpenRead($tunnelZip)
    try {
        $entry = $archive.Entries |
            Where-Object { $_.Name -ieq "cloudflared.exe" } |
            Select-Object -First 1
        if ($null -eq $entry) {
            throw "The archive '$tunnelZip' does not contain cloudflared.exe; the bundled tunnel runtime is incomplete."
        }

        Extract-ZipEntry -Entry $entry -Destination $cloudflaredDestination
        Write-Host "Extracted cloudflared.exe from $tunnelAssetName"
    }
    finally {
        $archive.Dispose()
    }
}

$licenseStaged = $false
if (-not [string]::IsNullOrWhiteSpace($TunnelClientLicensePath)) {
    Assert-File -Path $TunnelClientLicensePath -Description "The tunnel-client license file"
    Copy-Item -LiteralPath $TunnelClientLicensePath -Destination $tunnelLicenseDestination -Force
    $licenseStaged = $true
}
else {
    if (Test-Path -LiteralPath $tunnelZip -PathType Leaf) {
        $archive = [System.IO.Compression.ZipFile]::OpenRead($tunnelZip)
        try {
            $licenseEntry = $null
            foreach ($licenseName in @("LICENSE", "LICENSE.txt", "NOTICE", "NOTICE.txt")) {
                if ($null -eq $licenseEntry) {
                    $licenseEntry = $archive.Entries |
                        Where-Object {
                            $_.Length -gt 0 -and $_.Name -ieq $licenseName
                        } |
                        Select-Object -First 1
                }
            }

            if ($null -ne $licenseEntry) {
                Extract-ZipEntry -Entry $licenseEntry -Destination $tunnelLicenseDestination
                Write-Host "Extracted the tunnel-client license ($($licenseEntry.Name)) from $tunnelAssetName"
                $licenseStaged = $true
            }
        }
        finally {
            $archive.Dispose()
        }
    }

    if (-not $licenseStaged) {
        $licenseStaged = Save-RawTunnelLicense -VersionTag $TunnelClientVersion `
            -Destination $tunnelLicenseDestination -DownloadDirectory $downloads
    }

    if (-not $licenseStaged) {
        $rawLicenseBaseUrl = "https://raw.githubusercontent.com/openai/tunnel-client/$TunnelClientVersion"
        throw "The tunnel-client license could not be found in the downloaded ZIP or at '$rawLicenseBaseUrl/LICENSE' (also tried LICENSE.md and NOTICE). Re-run with -TunnelClientLicensePath pointing to the upstream license; the build will not omit it silently."
    }
}

Write-Step "Verifying staged executables"
Assert-ExecutableVersion -FilePath $nodeDestination -Label "Node.js"
Assert-ExecutableVersion -FilePath $tunnelDestination -Label "tunnel-client"
Assert-ExecutableVersion -FilePath $cloudflaredDestination -Label "cloudflared"

Write-Step "Installing production dependencies into the staged bridge"
Invoke-External -FilePath $bunExe -Arguments @(
    "install",
    "--production",
    "--frozen-lockfile",
    "--ignore-scripts"
) -WorkingDirectory $bridgeDirectory

$requiredPackages = @(
    "node_modules\@modelcontextprotocol\server\package.json",
    "node_modules\@modelcontextprotocol\node\package.json",
    "node_modules\commander\package.json",
    "node_modules\fflate\package.json",
    "node_modules\picomatch\package.json",
    "node_modules\zod\package.json"
)

foreach ($package in $requiredPackages) {
    Assert-File -Path (Join-Path $bridgeDirectory $package) -Description "The staged package '$package'"
}

$iscc = Find-Iscc
if ($null -eq $iscc) {
    throw "Inno Setup 6 (ISCC.exe) was not found on PATH or in Program Files. Install Inno Setup 6 to build the installer."
}

Write-Step "Compiling the installer with Inno Setup"
$stageForInno = $stage.TrimEnd("\")
$outputForInno = $buildOutput.TrimEnd("\")
$isccArguments = @(
    "/DAppVersion=$AppVersion",
    "/DStageDir=$stageForInno",
    "/O$outputForInno"
)

Push-Location -LiteralPath $PSScriptRoot
try {
    & $iscc @isccArguments $issScript
    if ($LASTEXITCODE -ne 0) {
        throw "Inno Setup failed with exit code $LASTEXITCODE."
    }
}
finally {
    Pop-Location
}

$setupPath = Join-Path $buildOutput "AgentBridgeSetup-$AppVersion-x64.exe"
if (-not (Test-Path -LiteralPath $setupPath -PathType Leaf)) {
    throw "Inno Setup reported success but '$setupPath' was not created."
}

$setupHash = Get-Sha256 -Path $setupPath
$setupSize = (Get-Item -LiteralPath $setupPath).Length

Write-Host ""
Write-Host "Installer:  $setupPath"
Write-Host "SHA-256:    $setupHash"
Write-Host ("Size:       {0:N0} bytes" -f $setupSize)
Write-Host "Staging:    $stage (kept; not deleted)"
Write-Host "Downloads:  $downloads (kept; not deleted)"
