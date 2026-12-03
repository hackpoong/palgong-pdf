$ErrorActionPreference = 'Stop'
$encoding = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $encoding
[Console]::OutputEncoding = $encoding
$engine = $null
$korean = $false
$reason = $null

try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    } | Select-Object -First 1
    $null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]
    $null = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]
    $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
    $null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
    $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
    $null = [Windows.Media.Ocr.OcrResult, Windows.Media.Ocr, ContentType=WindowsRuntime]
    $ko = [Windows.Globalization.Language]::new('ko')
    if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($ko)) {
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($ko)
        $korean = $null -ne $engine
    }
    if ($null -eq $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
    if ($null -eq $engine) { $reason = '사용할 수 있는 Windows OCR 언어가 없습니다.' }
} catch {
    $reason = 'Windows OCR 엔진을 초기화하지 못했습니다.'
}

function Wait-WinRt($operation, [type] $type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
    $task.GetAwaiter().GetResult()
}

while ($null -ne ($message = [Console]::ReadLine())) {
    $response = @{ id = $null; ok = $false }
    $stream = $null
    $bitmap = $null
    try {
        $request = ConvertFrom-Json -InputObject $message
        $response.id = $request.id
        $response.available = $null -ne $engine
        $response.korean = $korean
        if ($null -eq $engine) {
            $response.reason = $reason
        } elseif (!$request.png) {
            $response.ok = $true
        } else {
            $file = Wait-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync([string] $request.png)) ([Windows.Storage.StorageFile])
            $read = [Windows.Storage.FileAccessMode, Windows.Storage, ContentType=WindowsRuntime]::Read
            $stream = Wait-WinRt ($file.OpenAsync($read)) ([Windows.Storage.Streams.IRandomAccessStream])
            $decoder = Wait-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
            $format = [Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Graphics.Imaging, ContentType=WindowsRuntime]::Bgra8
            $alpha = [Windows.Graphics.Imaging.BitmapAlphaMode, Windows.Graphics.Imaging, ContentType=WindowsRuntime]::Ignore
            $bitmap = Wait-WinRt ($decoder.GetSoftwareBitmapAsync($format, $alpha)) ([Windows.Graphics.Imaging.SoftwareBitmap])
            $stream.Dispose()
            $stream = $null
            $result = Wait-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
            $response.lines = @(
                foreach ($line in $result.Lines) {
                    @{ text = $line.Text; words = @(
                        foreach ($word in $line.Words) {
                            $r = $word.BoundingRect
                            @{ text = $word.Text; x = $r.X; y = $r.Y; w = $r.Width; h = $r.Height }
                        }
                    ) }
                }
            )
            $response.angle = $result.TextAngle
            $response.ok = $true
        }
    } catch {
        $response.reason = 'Windows OCR이 이 쪽을 인식하지 못했습니다.'
    } finally {
        if ($null -ne $bitmap) { $bitmap.Dispose() }
        if ($null -ne $stream) { $stream.Dispose() }
    }
    [Console]::WriteLine((ConvertTo-Json -InputObject $response -Depth 6 -Compress))
}
