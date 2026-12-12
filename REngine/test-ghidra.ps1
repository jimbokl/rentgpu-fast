# Offline integration test. Live mode additionally requests the active loopback model.
param([switch]$Live, [string]$Distro='Ubuntu-24.04')
$ErrorActionPreference='Stop'
Set-Location -LiteralPath $PSScriptRoot
$exe=Join-Path $PWD 'target\release\rengine.exe'
if (-not (Test-Path -LiteralPath $exe)) {throw 'Build REngine first'}
$root=Join-Path $PWD 'work'
New-Item -Path $root -ItemType Directory -Force | Out-Null
if ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint) {throw 'Unsafe work path'}
$prefix=[guid]::NewGuid().ToString('N')
foreach ($arch in 'x86_64','aarch64') {
    $out="work/$prefix-$arch.o"
    $selector=if ($arch -eq 'x86_64') {'func0'} else {'0x100000'}
    try {
        'int func0(int a, int b) { return a > b ? a : b; }' | wsl -d $Distro -- clang "--target=$arch-linux-gnu" -O2 -x c - -c -o $out
        if ($LASTEXITCODE) {throw "Clang failed on $arch"}
        $reply = & $exe ghidra $out -f $selector --extract-only
        if ($LASTEXITCODE -or ($reply -join ' ') -notmatch 'func0\s*\(') {throw "Decompilation failed on $arch"}
        if ($Live) {
            $answer = & $exe ghidra $out -f $selector
            if ($LASTEXITCODE -or ($answer -join ' ') -notmatch 'func0\s*\(') {throw "Missing function on $arch"}
            $answer
        }
        Write-Output "OK $arch"
    } finally {
        if (Test-Path -LiteralPath $out) {Remove-Item -LiteralPath $out}
    }
}
