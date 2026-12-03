param([string]$ModulePath, [switch]$RegistryDryRun, [switch]$RegisteredOnly, [switch]$RegistryManagedByApp)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$hwp = $null
$owned = $null
$keyPath = 'Software\HNC\HwpAutomation\Modules'

function Send-Line($data) {
    [Console]::WriteLine((ConvertTo-Json -InputObject $data -Compress))
}

function Send-Step([string]$step, [bool]$access = $false) {
    $line = @{ id = $req.id; stage = $step; access = $access }
    if ($null -ne $owned) {
        $line.pid = $owned.pid
        $line.started = if ($RegisteredOnly) { [string]$owned.started } else { $owned.started }
    }
    Send-Line $line
}

function Get-HwpInstances {
    foreach ($process in @(Get-Process -Name Hwp -ErrorAction SilentlyContinue)) {
        try { @{ pid = $process.Id; started = $process.StartTime.ToFileTimeUtc() } }
        catch { }
        finally { $process.Dispose() }
    }
}

function Get-FilePathModule([string]$dll) {
    if ($RegistryDryRun -or -not $dll -or -not [IO.File]::Exists($dll)) { return $null }
    $name = [IO.Path]::GetFileNameWithoutExtension($dll)
    if ($RegisteredOnly) { return @{ name = $name } }
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($keyPath)
    try {
        $current = if ($null -ne $key) { $key.GetValue($name) }
    } finally {
        if ($null -ne $key) { $key.Dispose() }
    }
    if ($current -ieq $dll) { return @{ name = $name } }
    $name = 'PalgongPDF-' + [guid]::NewGuid().ToString()
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($keyPath)
    try {
        $key.SetValue($name, $dll, [Microsoft.Win32.RegistryValueKind]::String)
        return @{ name = $name; created = $true }
    } finally { $key.Dispose() }
}

function Remove-FilePathModule($module) {
    if (-not $module.created) { return }
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($keyPath, $true)
    if ($null -eq $key) { return }
    try {
        if ($key.GetValue($module.name) -ceq $ModulePath) {
            $key.DeleteValue($module.name, $false)
        }
    } finally {
        $key.Dispose()
    }
}

function Test-HwpDocument([string]$file) {
    if ([IO.Path]::GetExtension($file) -ieq '.hwp') {
        return $hwp.GetFileInfo($file).Item('Format') -like 'HWP*'
    }
    # 한컴오피스 2020의 GetFileInfo는 정상 HWPX도 UNKNOWN으로 반환한다.
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $package = [IO.Compression.ZipFile]::OpenRead($file)
    try { return $null -ne $package.GetEntry('mimetype') }
    finally { $package.Dispose() }
}

try {
    while ($null -ne ($line = [Console]::ReadLine())) {
        $req = ConvertFrom-Json -InputObject $line
        $result = @{ id = $req.id; ok = $false }
        if ($null -eq $hwp) {
            $before = @{}
            foreach ($instance in (Get-HwpInstances)) { $before[$instance.pid] = $instance.started }
            if ($RegisteredOnly -and ($before.Count -gt 0 -or @(Get-Process -Name Hwp -ErrorAction SilentlyContinue).Count -gt 0)) {
                Send-Line @{ id = $req.id; ok = $false; error = 'hwp_running' }
                break
            }
            Send-Step 'init'
            try { $hwp = New-Object -ComObject HWPFrame.HwpObject } catch { }
            $new = @(Get-HwpInstances | Where-Object { $before[$_.pid] -ne $_.started })
            if ($new.Count -eq 1) { $owned = $new[0] }
            if ($RegisteredOnly -and $null -eq $owned) {
                Send-Line @{ id = $req.id; ok = $false; error = 'hwp_owner' }
                break
            }
            if ($null -eq $hwp) {
                Send-Line @{ id = $req.id; ok = $false; error = 'nohwp'; pid = $owned.pid; started = $owned.started }
                continue
            }
            Send-Step 'module'
            try { [void]$hwp.SetMessageBoxMode(0x00222421) } catch { }
            if ($null -ne $owned) { try { $hwp.XHwpWindows.Item(0).Visible = $false } catch { } }
        }
        $module = $null
        try {
            $registered = $false
            try {
                $module = if ($RegistryManagedByApp) { @{ name = $req.module } } else { Get-FilePathModule $ModulePath }
                if ($module.name) { $registered = [bool]$hwp.RegisterModule('FilePathCheckDLL', $module.name) }
            } catch { $registered = $false }
            if ($RegisteredOnly -and -not $registered) {
                Send-Line @{ id = $req.id; ok = $false; error = 'hwp_module' }
                break
            }
            if (-not $req.src) {
                $result.ok = $true
                Send-Line $result
                continue
            }
            $step = 'open'
            try {
                Send-Step $step (-not $registered)
                if (-not $registered) { try { $hwp.XHwpWindows.Item(0).Visible = $true } catch { } }
                if (-not (Test-HwpDocument $req.src)) { throw 'Format' }
                if (-not $hwp.Open($req.src, '', 'forceopen:true')) { throw 'Open' }
                $step = 'save'
                Send-Step $step
                if (-not $hwp.SaveAs($req.out, 'PDF', '') -or -not [IO.File]::Exists($req.out)) { throw 'SaveAs' }
                $result.ok = $true
            } catch { $result.error = $step }
            Send-Step 'clear'
            $result.clear = $true
            Send-Line $result
            $cleared = $true
            try { [void]$hwp.Clear(1) } catch { $cleared = $false }
            Send-Line @{ id = $req.id; cleared = $cleared }
        } finally {
            Remove-FilePathModule $module
        }
    }
} finally {
    if ($null -ne $hwp) {
        try { if ($null -ne $owned) { $hwp.Quit() | Out-Null } }
        finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($hwp) }
    }
}
