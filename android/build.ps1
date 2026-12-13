param(
    [switch]$Inspect,
    [string]$Node = $(if ($env:MAINLINE_NODE) { $env:MAINLINE_NODE } else { (Get-Command node.exe).Source }),
    [string]$Go = $(if ($env:MAINLINE_GO_TOOL) { $env:MAINLINE_GO_TOOL } else { (Get-Command go.exe).Source }),
    [string]$Sdk = "$env:LOCALAPPDATA\Android\Sdk",
    [string]$Output
)
$ErrorActionPreference = 'Stop'
$androidDir = $PSScriptRoot
$projectDir = Split-Path $androidDir
$stage = Join-Path ([IO.Path]::GetTempPath()) ("mainline-apk-" + [guid]::NewGuid().ToString("N"))
if (!$Output) {
    $Output = if ($Inspect) { Join-Path $stage 'inspect.apk' } else {Join-Path $androidDir '主线笔记-安卓登录版.apk'}
}
$assets = Join-Path $stage 'assets'
$res = Join-Path $stage 'res/drawable-nodpi'
$classes = Join-Path $stage 'classes'
$dex = Join-Path $stage 'dex'
$toolsDir = Join-Path $Sdk 'build-tools/36.0.0'
$wechatVersion = '6.8.40'
$wechatHash = 'c3c3215f2bc7f6aad0454541f9bdd91878cdb15b64d35e194a6c9240000c5d48'
$wechatArchive = Join-Path $env:LOCALAPPDATA "MainlineNotes/build-cache/wechat-sdk-android-$wechatVersion.aar"
$wechatJar = Join-Path $stage 'wechat-opensdk.jar'
$platform = Join-Path $Sdk 'platforms/android-34/android.jar'
$javac = (Get-Command javac.exe).Source
$jdk = Split-Path $javac
$store = Join-Path $env:USERPROFILE '.android/debug.keystore'
function Run([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) {throw "$Program exited with $LASTEXITCODE"}
}
function Write-NotebookIcon([Drawing.Image]$Source, [int]$Size, [string]$Destination) {
    $bitmap = [Drawing.Bitmap]::new($Size,$Size)
    try {
        $surface = [Drawing.Graphics]::FromImage($bitmap)
        try {
            $surface.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $surface.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
            $surface.DrawImage($Source,[Drawing.Rectangle]::new(0,0,$Size,$Size))
        } finally { $surface.Dispose() }
        $bitmap.Save($Destination,[Drawing.Imaging.ImageFormat]::Png)
    } finally { $bitmap.Dispose() }
}
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.IO.Compression.FileSystem
New-Item -ItemType Directory -Force -Path $assets,$res,$classes,$dex | Out-Null
if (!(Test-Path -LiteralPath $wechatArchive) -or (Get-FileHash -LiteralPath $wechatArchive -Algorithm SHA256).Hash -ne $wechatHash) {
    $wechatArchive = Join-Path $stage 'wechat.aar'
    Invoke-WebRequest -UseBasicParsing -Uri "https://repo.maven.apache.org/maven2/com/tencent/mm/opensdk/wechat-sdk-android/$wechatVersion/wechat-sdk-android-$wechatVersion.aar" -OutFile $wechatArchive
}
if ((Get-FileHash -LiteralPath $wechatArchive -Algorithm SHA256).Hash -ne $wechatHash) { throw 'WeChat OpenSDK checksum mismatch' }
$archive=[IO.Compression.ZipFile]::OpenRead($wechatArchive)
try {[IO.Compression.ZipFileExtensions]::ExtractToFile($archive.GetEntry('classes.jar'),$wechatJar)} finally {$archive.Dispose()}
$icon = [Drawing.Image]::FromFile((Join-Path $projectDir 'assets/mainline-notes.png'))
$headerIcon = Join-Path $assets 'icon.png'
try {
    Write-NotebookIcon $icon 108 $headerIcon
    Write-NotebookIcon $icon 192 (Join-Path $res 'notebook.png')
} finally { $icon.Dispose() }
Run $Node @((Join-Path $androidDir 'bundle.mjs'),$assets,$headerIcon)
$envBefore=@($env:GOOS,$env:GOARCH,$env:CGO_ENABLED)
Push-Location $projectDir
try {
    $env:GOOS='js'; $env:GOARCH='wasm'; $env:CGO_ENABLED='0'
    $sources = @(Get-ChildItem note_*.go,sync_*.go,records.go,profiles.go,todo_columns.go,mobile_js.go | Where-Object { $_.Name -ne 'note_provider.go' -and !$_.Name.EndsWith('_test.go') } | ForEach-Object Name)
    Run $Go (@('build','-trimpath','-ldflags','-s -w','-o',(Join-Path $assets 'engine.wasm')) + $sources)
    $goRoot = & $Go env GOROOT
    Copy-Item -LiteralPath (Join-Path $goRoot 'lib/wasm/wasm_exec.js') -Destination $assets
} finally {
    $env:GOOS,$env:GOARCH,$env:CGO_ENABLED=$envBefore
    Pop-Location
}
$manifest=Join-Path $stage 'AndroidManifest.xml'
[xml]$xml=Get-Content -LiteralPath (Join-Path $androidDir 'AndroidManifest.xml') -Raw -Encoding utf8
if ($Inspect) {$xml.manifest.application.SetAttribute('debuggable','http://schemas.android.com/apk/res/android','true') | Out-Null}
$xml.Save($manifest)
Run (Join-Path $toolsDir 'aapt2.exe') @('compile','--dir',(Join-Path $stage 'res'),'-o',(Join-Path $stage 'res.zip'))
$unsigned=Join-Path $stage 'unsigned.apk'
Run (Join-Path $toolsDir 'aapt2.exe') @('link','-I',$platform,'--manifest',$manifest,'-o',$unsigned,(Join-Path $stage 'res.zip'))
Run $javac @('--release','8','-encoding','UTF-8','-classpath',"$platform;$wechatJar",'-d',$classes,
    (Join-Path $androidDir 'NotebookActivity.java'),(Join-Path $androidDir 'VoiceObjectUpload.java'),
    (Join-Path $androidDir 'WechatLogin.java'),(Join-Path $androidDir 'wxapi/WXEntryActivity.java'))
$classJar=Join-Path $stage 'classes.jar'
Run (Join-Path $jdk 'jar.exe') @('--create','--file',$classJar,'-C',$classes,'.')
Run (Join-Path $toolsDir 'd8.bat') @('--min-api','28','--lib',$platform,'--output',$dex,$classJar,$wechatJar)
Run (Join-Path $jdk 'jar.exe') @('--update','--file',$unsigned,'-C',$dex,'classes.dex','-C',$stage,'assets')
$aligned=Join-Path $stage 'aligned.apk'
Run (Join-Path $toolsDir 'zipalign.exe') @('-p','-f','4',$unsigned,$aligned)
if (!(Test-Path -LiteralPath $store)) {throw 'A local Android development signing key is required.'}
$signed = Join-Path $stage 'signed.apk'
Run (Join-Path $toolsDir 'apksigner.bat') @('sign','--ks',$store,'--ks-key-alias','androiddebugkey','--ks-pass','pass:android','--v4-signing-enabled','false','--out',$signed,$aligned)
Run (Join-Path $toolsDir 'apksigner.bat') @('verify','--verbose',$signed)
Copy-Item -LiteralPath $signed -Destination $Output -Force
Write-Output $Output
