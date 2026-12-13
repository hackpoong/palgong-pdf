[CmdletBinding()]
param(
    [string]$Destination = 'D:\Dev\ONpdf-public',
    [string]$ScanReport,
    [string]$PrivateTerms = 'D:\Dev\ONpdf-work\private-terms.txt'
)

$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$destinationPath = [IO.Path]::GetFullPath($Destination).TrimEnd('\')
$destinationRoot = [IO.Path]::GetPathRoot($destinationPath).TrimEnd('\')
if ($destinationPath -eq $destinationRoot -or $source -eq $destinationPath -or
    $source.StartsWith($destinationPath + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw '내보낼 폴더가 소스 폴더 또는 그 상위 폴더입니다.'
}

function Assert-PlainPath([string]$Path) {
    for ($parent = $Path; $parent; $parent = Split-Path -Path $parent -Parent) {
        if ((Test-Path -LiteralPath $parent) -and
            (Get-Item -LiteralPath $parent -Force).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
            throw "연결된 경로를 사용할 수 없습니다. $parent"
        }
    }
}
function Assert-PlainTree([string]$Directory) {
    foreach ($entry in Get-ChildItem -LiteralPath $Directory -Force) {
        if ($entry.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
            throw "내보낼 폴더에 연결된 경로가 있습니다. $($entry.FullName)"
        }
        if ($entry.PSIsContainer) { Assert-PlainTree $entry.FullName }
    }
}

Assert-PlainPath $destinationPath
if (Test-Path -LiteralPath $destinationPath) {
    if ($destinationPath -ne 'D:\Dev\ONpdf-public' -or
        !(Test-Path -LiteralPath $destinationPath -PathType Container)) {
        throw '기존 폴더를 다시 만드는 작업은 D:\Dev\ONpdf-public에서만 지원합니다.'
    }
    Assert-PlainTree $destinationPath
    # keep git history: clear everything except .git
    Get-ChildItem -LiteralPath $destinationPath -Force | Where-Object { $_.Name -ne '.git' } |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force }
}
New-Item -ItemType Directory -Force -Path $destinationPath | Out-Null

function Copy-Source([string]$RelativePath) {
    $item = Get-Item -LiteralPath (Join-Path $source $RelativePath) -Force
    if ($item.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) { return }
    if ($item.PSIsContainer) {
        if ($RelativePath -eq 'src-tauri\gen' -or $item.Name -match '^(?:dist.*|build.*|release|target|node_modules|\.git|\.cache|cache|logs?|coverage|__pycache__)$') { return }
        foreach ($child in Get-ChildItem -LiteralPath $item.FullName -Force) {
            Copy-Source (Join-Path $RelativePath $child.Name)
        }
        return
    }
    if ($item.Name -match '^(?:\.env(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|.*\.(?:key|pem|pfx|p12|ppk|snk|token|log|tmp|cache|bak|sig)|\.DS_Store|Thumbs\.db)$') { return }
    if ($RelativePath -like 'vendor\hwp\*.dll') { return }
    # scripts: only what building and the engine test need (internal check scripts hold work data)
    if ($RelativePath -like 'scripts\*' -and $item.Name -notin $publicScripts) { return }
    $output = Join-Path $destinationPath $RelativePath
    New-Item -ItemType Directory -Force -Path (Split-Path -Path $output -Parent) | Out-Null
    Copy-Item -LiteralPath $item.FullName -Destination $output
}

$publicScripts = @('build-assets.mjs', 'build-tauri.mjs', 'prepare-tauri.mjs', 'make-icon.js', 'release.ps1', 'export-public.ps1',
    'test-engine.mjs', 'testlib.mjs', 'gwanoe-check.mjs', 'hwpx-structure.mjs', 'make-notices.mjs')
$entries = @('app', 'crates', 'main', 'resources', 'scripts', 'src-tauri', 'package.json', 'package-lock.json', 'README.md', 'LICENSE')
if (Test-Path -LiteralPath (Join-Path $source 'vendor\hwp')) { $entries += 'vendor\hwp' }
foreach ($entry in $entries) { Copy-Source $entry }
Write-Host "공개 소스 복사 완료 $destinationPath"

if (!$ScanReport) { return }

Add-Type -AssemblyName System.IO.Compression.FileSystem
$files = @(Get-ChildItem -LiteralPath $destinationPath -File -Recurse -Force)
$personal = [System.Collections.Generic.List[string]]::new()
$paths = [System.Collections.Generic.List[string]]::new()
$secrets = [System.Collections.Generic.List[string]]::new()
$documents = [System.Collections.Generic.List[string]]::new()
$patterns = [ordered]@{
    '이름 후보' = '(?:성명|이름|담당자|작성자|확인자|신청자|예금주)\s*["'']?\s*[:=：]\s*["'']?\s*[가-힣]{2,4}(?![가-힣])|(?<![가-힣])(?:홍길동|김철수|이영희|박민수|김민수|김민지|김영희|김영수|이민수|이정민|박지훈|김지영)(?![가-힣])'
    '업무·사용자 경로' = '★업무|ONpdf-work|[A-Z]:[\\/]+Users[\\/]+[^\\/]+|/home/[^/\s]+|/Users/[^/\s]+|[\\/]Users[\\/]+[^\\/]+'
    '서비스 주소' = 'script\.google(?:usercontent)?\.com'
    '키·토큰 후보' = 'BEGIN (?:[A-Z]+ )*PRIVATE KEY|(?:RWRT|RWRU)[A-Za-z0-9+/]{60,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|sk-[A-Za-z0-9_-]{20,}|(?:api[_-]?key|secret|token|password)\s*["'']?\s*[:=]\s*["''][^"''\s]{16,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+'
    '연락처·개인 식별자 후보' = '\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b|\b01[016789][- ]?\d{3,4}[- ]?\d{4}\b|\b\d{6}-[1-8]\d{6}\b'
}
# Private terms (real names, departments) live outside the repo, one per line.
if ($PrivateTerms -and (Test-Path -LiteralPath $PrivateTerms)) {
    $terms = @(Get-Content -LiteralPath $PrivateTerms -Encoding UTF8 | Where-Object { $_.Trim() } | ForEach-Object { [regex]::Escape($_.Trim()) })
    if ($terms.Count) { $patterns.Insert(0, '비공개 용어', ($terms -join '|')) }
}
function Find-Hits([string]$Content, [string]$Location) {
    $line = 0
    foreach ($text in $Content -split "\r?\n") {
        ++$line
        foreach ($rule in $patterns.GetEnumerator()) {
            if ($text -notmatch $rule.Value) { continue }
            $entry = '- {0}:{1} ({2})' -f $Location, $line, $rule.Key
            switch ($rule.Key) {
                '업무·사용자 경로' { $paths.Add($entry) }
                { $_ -in @('키·토큰 후보', '서비스 주소') } { $secrets.Add($entry) }
                default { $personal.Add($entry) }
            }
        }
    }
}
foreach ($file in $files) {
    $relative = $file.FullName.Substring($destinationPath.Length + 1).Replace('\', '/')
    if ($file.Extension -match '^\.(?:pdf|xlsx?|xlsm|ods|docx?|hwpx?|pptx?|odt|csv|tsv)$') {
        $documents.Add("- $relative — 양식이나 실제 문서에서 유래했는지 확인이 필요한 파일")
    }
    if ($file.Extension -match '^\.(?:xlsx|xlsm|docx|hwpx|pptx|odt|ods)$') {
        $archive = [IO.Compression.ZipFile]::OpenRead($file.FullName)
        try {
            foreach ($entry in $archive.Entries | Where-Object { $_.FullName -match '\.(?:xml|rels)$' }) {
                $reader = [IO.StreamReader]::new($entry.Open())
                try { Find-Hits $reader.ReadToEnd() "$relative!$($entry.FullName)" }
                finally { $reader.Dispose() }
            }
        } finally { $archive.Dispose() }
    } elseif ($file.Extension -match '^\.(?:js|mjs|cjs|json|toml|lock|rs|nsi|nsh|ps1|cmd|bat|html|css|md|txt|xml|svg|ini|ya?ml|csv|tsv)$' -or $relative -eq 'LICENSE') {
        Find-Hits ([IO.File]::ReadAllText($file.FullName)) $relative
    }
}

function Write-Section([string]$Title, $Entries) {
    "## $Title"
    ''
    if ($Entries.Count) { $Entries } else { '- 일치 항목 없음' }
    ''
}

$report = @(
    '# 팔공PDF 공개 소스 검사'
    ''
    ('- 검사 파일 {0}개 · {1}' -f $files.Count, [DateTime]::Now.ToString('yyyy-MM-dd HH:mm'))
    '- 경로는 공개 사본 기준입니다. 일치한 원문은 기록하지 않았습니다.'
    '- 이름·연락처·토큰 패턴에는 예시와 오탐이 포함될 수 있습니다. Office ZIP 내부 XML도 검사했습니다.'
    ''
    Write-Section '(a) 실명·부서명·연락처 후보' ($personal | Sort-Object -Unique)
    Write-Section '(b) 업무 폴더·사용자 경로' ($paths | Sort-Object -Unique)
    Write-Section '(c) 키·토큰·서비스 주소 후보' ($secrets | Sort-Object -Unique)
    Write-Section '(d) 출처 검토 대상 문서' $documents
    '## (e) 용량 상위 20개'
    ''
    '| 파일 | 바이트 |'
    '| --- | ---: |'
    $files | Sort-Object Length -Descending | Select-Object -First 20 | ForEach-Object {
        '| {0} | {1:N0} |' -f $_.FullName.Substring($destinationPath.Length + 1).Replace('\', '/'), $_.Length
    }
)
[IO.File]::WriteAllLines([IO.Path]::GetFullPath($ScanReport), [string[]]$report)
