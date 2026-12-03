[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$package = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$config = Get-Content -LiteralPath (Join-Path $root 'src-tauri\updater.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$repo = $config.githubRepo
$version = $package.version
if ($repo -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') {
    throw 'src-tauri/updater.json의 githubRepo에 owner/repo를 넣어 주세요.'
}
if ($version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') { throw 'package.json의 버전이 올바르지 않습니다.' }

$tag = "v$version"
$setupName = "PalgongPDF-Setup-$version.exe"
$sourceName = "PalgongPDF-Source-$version.zip"
$releaseRoot = Join-Path $root 'release'
$output = Join-Path $releaseRoot $tag
if (Test-Path -LiteralPath $output) { throw "이미 배포 폴더가 있습니다. $output" }
New-Item -ItemType Directory -Force -Path $releaseRoot | Out-Null
$stage = Join-Path $releaseRoot ('.stage-' + [Guid]::NewGuid().ToString('N'))
$assets = Join-Path $stage 'assets'
$source = Join-Path $stage 'source'
New-Item -ItemType Directory -Path $assets | Out-Null

$envNames = @('TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD', 'ONPDF_DIST_DIR', 'ONPDF_SETUP_NAME')
$previous = @{}
foreach ($name in $envNames) { $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
Push-Location -LiteralPath $root
try {
    $encodedNotes = & node --no-warnings --input-type=module -e "import { PATCH_NOTES } from './app/js/patchnotes.js'; console.log(Buffer.from(PATCH_NOTES.join('\n'), 'utf8').toString('base64'));"
    if ($LASTEXITCODE -ne 0) { throw '패치 노트를 읽지 못했습니다.' }
    $notes = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encodedNotes))

    $env:TAURI_SIGNING_PRIVATE_KEY = [IO.File]::ReadAllText('D:\Dev\keys\onpdf-updater.key')
    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ''
    $env:ONPDF_DIST_DIR = $assets
    $env:ONPDF_SETUP_NAME = $setupName
    & npm.cmd run tauri:build
    if ($LASTEXITCODE -ne 0) { throw '서명 빌드에 실패했습니다.' }
} finally {
    foreach ($name in $envNames) { [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process') }
    Pop-Location
}

$signature = [IO.File]::ReadAllText((Join-Path $assets "$setupName.sig")).Trim()
if (!$signature) { throw '서명 파일이 비어 있습니다.' }
$manifest = [ordered]@{
    version = $version
    notes = $notes
    pub_date = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
    platforms = @{
        'windows-x86_64' = @{
            signature = $signature
            url = "https://github.com/$repo/releases/download/$tag/$setupName"
        }
    }
}
[IO.File]::WriteAllText((Join-Path $assets 'latest.json'), ($manifest | ConvertTo-Json -Depth 5))
# fixed-name copy so a board post can always link to the latest installer
$fixedName = 'PalgongPDF-Setup.exe'
Copy-Item -LiteralPath (Join-Path $assets $setupName) -Destination (Join-Path $assets $fixedName)
$notesName = 'release-notes.md'
$notesBody = (($notes -split "`n" | Where-Object { $_.Trim() } | ForEach-Object { "- $_" }) -join "`n") +
    "`n`n설치 파일: $setupName (항상 최신판 링크용 복사본: $fixedName)`n소스 코드: $sourceName (AGPL-3.0-or-later)`n"
[IO.File]::WriteAllText((Join-Path $assets $notesName), $notesBody, (New-Object Text.UTF8Encoding $false))

& (Join-Path $PSScriptRoot 'export-public.ps1') -Destination $source
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($source, (Join-Path $assets $sourceName))
$resolvedStage = (Resolve-Path -LiteralPath $stage).Path
$resolvedSource = (Resolve-Path -LiteralPath $source).Path
if ($resolvedSource -ne (Join-Path $resolvedStage 'source') -or
    !$resolvedStage.StartsWith($releaseRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw '배포 작업 폴더를 확인하지 못했습니다.'
}
Remove-Item -LiteralPath $resolvedSource -Force -Recurse
[IO.Directory]::Move($assets, $output)
Remove-Item -LiteralPath $resolvedStage

$files = @($setupName, "$setupName.sig", 'latest.json', $fixedName, $sourceName) | ForEach-Object { '"' + (Join-Path $output $_) + '"' }
Write-Host ('gh release create {0} --repo {1} --title "팔공PDF {2}" --notes-file "{3}" {4}' -f $tag, $repo, $version, (Join-Path $output $notesName), ($files -join ' '))
Write-Host "게시글용 링크: https://github.com/$repo/releases/latest/download/$fixedName"
