param(
    [int]$Seed=20261212,
    [string]$Ghidra='C:\tools\ghidra_12.2_PUBLIC',
    [string]$JavaHome='C:\Program Files\Eclipse Adoptium\jdk-25.0.5.10002-hotspot',
    [string]$Distro='Ubuntu-24.04'
)
$ErrorActionPreference='Stop'
Set-Location -LiteralPath $PSScriptRoot
$env:JAVA_HOME=$JavaHome
wsl -d $Distro -- python3 fresh.py build --seed $Seed
if ($LASTEXITCODE) {throw 'Clang failed'}
$work=Join-Path $PSScriptRoot 'cache\fresh'
foreach ($name in 'x64-O0','x64-O2','arm64-O2') {
    $cpu=if ($name -like 'arm*') {'AARCH64:LE:64:v8A'} else {'x86:LE:64:default'}
    $file=Join-Path $work $name
    $project='bench'+[guid]::NewGuid().ToString('N')
    $abi=if ($name -like 'arm*') {'default'} else {'gcc'}
    & "$Ghidra\support\analyzeHeadless.bat" $work $project -import "$file.bin" -loader BinaryLoader -processor $cpu -cspec $abi -noanalysis -scriptPath "$PSScriptRoot\ghidra" -postScript RetestExport.java $file -deleteProject 2>&1 | Out-File "$file.log" -Encoding utf8
    if ($LASTEXITCODE -or -not (Select-String -Quiet -Path "$file.log" -Pattern 'RETEST_EXPORTED 12')) { throw "See $file.log" }
}
python fresh.py collect
if ($LASTEXITCODE) {throw 'Incomplete Ghidra output'}
