$ErrorActionPreference = 'Stop'
$nodeExecutable = if ($env:MAINLINE_NODE -and (Test-Path -LiteralPath $env:MAINLINE_NODE)) {
    $env:MAINLINE_NODE
} elseif (Test-Path -LiteralPath (Join-Path $PSScriptRoot '.toolchain\node\node.exe')) {
    Join-Path $PSScriptRoot '.toolchain\node\node.exe'
} else {
    (Get-Command node.exe).Source
}
& $nodeExecutable (Join-Path $PSScriptRoot 'desktop/update.mjs')
exit $LASTEXITCODE
