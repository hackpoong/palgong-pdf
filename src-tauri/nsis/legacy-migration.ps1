param(
    [Parameter(Mandatory=$true)][ValidateSet('Prepare','Remove')][string]$Phase,
    [Parameter(Mandatory=$true)][string]$Snapshot
)

$ErrorActionPreference = 'Stop'
$uninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall'
$migrationKey = 'HKCU:\Software\PalgongPDF\Migration'
$logDir = Join-Path $env:LOCALAPPDATA 'PalgongPDF'
$oldLocal = Join-Path $env:LOCALAPPDATA 'ONpdf'
$oldWebview = Join-Path $env:LOCALAPPDATA 'kr.onpdf.app'
$oldRoaming = Join-Path $env:APPDATA '온PDF'

function Write-MigrationLog([string]$Message) {
    [IO.Directory]::CreateDirectory($logDir) | Out-Null
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    [IO.File]::AppendAllText((Join-Path $logDir 'resident.log'), "$now installer migration $Message$([Environment]::NewLine)")
}

function Get-Executable([string]$Command) {
    if ($Command -match '^\s*"([^"]+\.exe)"') { return $Matches[1] }
    if ($Command -match '^\s*([^"]+?\.exe)(?:[\s,]|$)') { return $Matches[1] }
    return ''
}

function Get-LegacyInstalls {
    $seen = @{}
    foreach ($hive in @('CurrentUser','LocalMachine')) {
        foreach ($view in @('Registry64','Registry32')) {
            $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
            try {
                $root = $base.OpenSubKey($uninstallKey)
                if (!$root) { continue }
                try {
                    foreach ($name in $root.GetSubKeyNames()) {
                        $key = $root.OpenSubKey($name)
                        if (!$key) { continue }
                        try {
                            if ($key.GetValue('DisplayName') -cne '온PDF') { continue }
                            $dir = ([string]$key.GetValue('InstallLocation')).Trim().Trim('"')
                            $uninstaller = Get-Executable $key.GetValue('UninstallString')
                            if (!$uninstaller) { $uninstaller = Get-Executable $key.GetValue('QuietUninstallString') }
                            if (!$dir) {
                                $display = Get-Executable $key.GetValue('DisplayIcon')
                                if ($display) { $dir = Split-Path -Parent $display }
                                elseif ($uninstaller) { $dir = Split-Path -Parent $uninstaller }
                            }
                            if (!$dir -or ![IO.Path]::IsPathRooted($dir)) {
                                Write-MigrationLog "$hive [$name]: install path unavailable"
                                continue
                            }
                            $dir = [IO.Path]::GetFullPath($dir).TrimEnd('\')
                            $scope = "$hive|$dir"
                            if ($seen.ContainsKey($scope)) { continue }
                            $seen[$scope] = $true
                            $exe = Join-Path $dir 'ONpdf.exe'
                            $kind = if (Test-Path -LiteralPath (Join-Path $dir 'resources\app.asar') -PathType Leaf) {
                                'Electron'
                            } elseif ([IO.Path]::GetFileName($uninstaller) -ieq 'uninstall.exe' -or
                                $key.GetValue('MainBinaryName') -ieq 'ONpdf.exe') {
                                'Tauri'
                            } else {
                                'Unknown'
                            }
                            Write-MigrationLog "$hive $kind [$name] $dir"
                            if ($kind -eq 'Electron' -and (Test-Path -LiteralPath $oldRoaming -PathType Container)) {
                                Write-MigrationLog "Electron data location: $oldRoaming"
                            }
                            if ($hive -eq 'LocalMachine') {
                                Write-MigrationLog "all-users install retained: $dir"
                                continue
                            }
                            if ($kind -eq 'Unknown') { continue }
                            $n = [IO.Path]::GetFileName($uninstaller)
                            $expected = if ($kind -eq 'Tauri') { $n -ieq 'uninstall.exe' } else { $n -like 'Uninstall *.exe' }
                            if (!$expected -or ![IO.Path]::IsPathRooted($uninstaller) -or
                                (Split-Path -Parent ([IO.Path]::GetFullPath($uninstaller))).TrimEnd('\') -ine $dir) {
                                $uninstaller = ''
                            }
                            [pscustomobject]@{ Kind=$kind; Dir=$dir; Exe=$exe; Uninstaller=$uninstaller }
                        } finally { $key.Dispose() }
                    }
                } finally { $root.Dispose() }
            } finally { $base.Dispose() }
        }
    }
}

function Get-LegacyApp([string]$Exe) {
    Get-CimInstance Win32_Process -Filter "Name = 'ONpdf.exe'" | Where-Object { $_.ExecutablePath -ieq $Exe }
}

function Stop-LegacyApp($Install) {
    if (!(Get-LegacyApp $Install.Exe)) { return }
    Start-Process -FilePath $Install.Exe -ArgumentList '--quit' -WindowStyle Hidden | Out-Null
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
        if (!(Get-LegacyApp $Install.Exe)) { return }
        Start-Sleep -Milliseconds 200
    }
    Get-LegacyApp $Install.Exe | ForEach-Object {
        $process = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
        if ($process -and $process.Path -ieq $Install.Exe) {
            Stop-Process -InputObject $process -Force
            $process.WaitForExit(4000) | Out-Null
        }
    }
}

function Stop-LegacyWebview($Installs) {
    $folders = @($oldLocal, $oldWebview)
    foreach ($install in $Installs) {
        if ($install.Kind -eq 'Tauri') { $folders += $install.Exe + '.WebView2' }
    }
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    foreach ($item in (Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'")) {
        if ($item.CommandLine -notmatch '(?:^|\s)--user-data-dir(?:=|\s+)(?:"([^"]+)"|([^\s"]+))') { continue }
        $profile = ($Matches[1] + $Matches[2]).TrimEnd('\')
        foreach ($folder in $folders) {
            if ($profile -ieq $folder -or $profile.StartsWith($folder + '\', [StringComparison]::OrdinalIgnoreCase)) {
                if ((Invoke-CimMethod -InputObject $item -MethodName GetOwnerSid).Sid -eq $sid) {
                    $process = Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue
                    if ($process -and $process.ProcessName -ieq 'msedgewebview2') {
                        Stop-Process -InputObject $process -Force
                    }
                }
                break
            }
        }
    }
}

function Remove-LegacyRegistration($Removed) {
    $run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    foreach ($name in @('온PDF','ONpdf')) {
        $value = Get-ItemPropertyValue -LiteralPath $run -Name $name -ErrorAction SilentlyContinue
        if ((Get-Executable $value) -iin $Removed.Exe) {
            Remove-ItemProperty -LiteralPath $run -Name $name
        }
    }

    $shell = New-Object -ComObject WScript.Shell
    foreach ($folder in @(
        [Environment]::GetFolderPath('Programs'),
        [Environment]::GetFolderPath('DesktopDirectory')
    )) {
        Get-ChildItem -LiteralPath $folder -Filter '온PDF.lnk' -File -Recurse -ErrorAction SilentlyContinue |
            Where-Object { $shell.CreateShortcut($_.FullName).TargetPath -iin $Removed.Exe } |
            Remove-Item
    }

    $classes = 'HKCU:\Software\Classes'
    $prog = Join-Path $classes 'ONpdf.Document'
    $command = Get-Item -LiteralPath "$prog\shell\open\command" -ErrorAction SilentlyContinue
    if (!$command -or (Get-Executable $command.GetValue('')) -iin $Removed.Exe) {
        if (Test-Path -LiteralPath $prog) { Remove-Item -LiteralPath $prog -Recurse }
        Remove-ItemProperty -LiteralPath "$classes\.pdf\OpenWithProgids" -Name 'ONpdf.Document' -ErrorAction SilentlyContinue
    }
}

try {
    if ($Phase -eq 'Prepare') {
        $installs = @(Get-LegacyInstalls)
        if (!$installs.Count) { exit 0 }
        $installs | Export-Clixml -LiteralPath $Snapshot

        if (!(Test-Path -LiteralPath $migrationKey)) { New-Item -Path $migrationKey -Force | Out-Null }
        $choice = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.pdf\UserChoice'
        if ((Get-ItemPropertyValue -LiteralPath $choice -Name 'ProgId' -ErrorAction SilentlyContinue) -ieq 'ONpdf.Document') {
            New-ItemProperty -LiteralPath $migrationKey -Name WasDefaultPdf -Value 1 -PropertyType DWord -Force | Out-Null
        }
        if ($installs.Kind -contains 'Tauri') {
            New-ItemProperty -LiteralPath $migrationKey -Name LegacyTauri -Value 1 -PropertyType DWord -Force | Out-Null
        }
        if (!(Get-ItemPropertyValue -LiteralPath $migrationKey -Name Pending -ErrorAction SilentlyContinue)) {
            New-ItemProperty -LiteralPath $migrationKey -Name Pending -Value 1 -PropertyType DWord -Force | Out-Null
        }
        foreach ($install in $installs) { Stop-LegacyApp $install }
        if ($installs.Kind -contains 'Tauri') { Stop-LegacyWebview $installs }
        Write-MigrationLog 'legacy shutdown complete'
        exit 0
    }

    if (!(Test-Path -LiteralPath $Snapshot -PathType Leaf)) { exit 0 }
    $removed = @()
    foreach ($install in @(Import-Clixml -LiteralPath $Snapshot)) {
        if (!$install.Uninstaller -or !(Test-Path -LiteralPath $install.Uninstaller -PathType Leaf)) {
            Write-MigrationLog "uninstaller unavailable: $($install.Dir)"
            continue
        }
        if (Get-LegacyApp $install.Exe) {
            Write-MigrationLog "still running; removal skipped: $($install.Dir)"
            continue
        }
        $arguments = if ($install.Kind -eq 'Electron') { '/S /currentuser' } else { '/S' }
        $process = Start-Process -FilePath $install.Uninstaller -ArgumentList $arguments -WindowStyle Hidden -PassThru -Wait
        Write-MigrationLog "$($install.Kind) uninstaller exit $($process.ExitCode): $($install.Dir)"
        if ($process.ExitCode -eq 0) { $removed += $install }
    }
    if ($removed.Count) { Remove-LegacyRegistration $removed }
} catch {
    Write-MigrationLog "error: $($_.Exception.Message)"
    exit 1
}
