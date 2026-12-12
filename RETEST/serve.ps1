# Windows + WSL2 preset. Do not stop any server without checking its identity first.
param(
    [ValidateSet('status','rosetta','qwen','stop-rosetta')][string]$Action='status',
    [ValidateSet('stock','dflash','batch','ngram')][string]$Profile='stock',
    [ValidateRange(1,7)][int]$DraftTokens=7,
    [string]$Distro='Ubuntu-24.04',
    [string]$QwenStart='/opt/astra-3090/runtime/start-s4.sh'
)
$ErrorActionPreference='Stop'
Set-Location -LiteralPath $PSScriptRoot
$cache=Join-Path $PSScriptRoot 'cache'
$pidFile=Join-Path $cache 'llama.pid'
$exe=Join-Path $cache 'llama\llama-server.exe'
$model=Join-Path $cache 'rosetta-inkling2-mini-Q5_K_M.gguf'
$alias='rosetta-inkling2-mini-q5-k-m'
$qwenId='qwen4-35b-a3b-abliterated-q3-strata-1m'
function Get-LocalHealth([int]$Port) {
    try { Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 3 }
    catch { return $null }
}
function Wait-LocalModel([int]$Port,[string]$Name,[int]$Seconds) {
    $end=(Get-Date).AddSeconds($Seconds)
    do {
        $health=Get-LocalHealth $Port
        if ($health.status -eq 'ok') {
            $models=Invoke-RestMethod -Uri "http://127.0.0.1:$Port/v1/models" -TimeoutSec 5
            if ($models.data[0].id -ne $Name) {throw "Wrong model on $Port"}
            return $models.data[0].id
        }
        Start-Sleep 2
    } while ((Get-Date) -lt $end)
    throw "Timeout on $Port. Check the server logs."
}
function Stop-OwnRosetta {
    if (-not (Test-Path -LiteralPath $pidFile)) {
        if (Get-LocalHealth 8199) {throw 'Port 8199 already in use'}
        return
    }
    $processId=[int](Get-Content -LiteralPath $pidFile -Raw)
    $proc=Get-CimInstance Win32_Process -Filter "ProcessId=$processId"
    if ($proc) {
        if ($proc.ExecutablePath -ne $exe -or $proc.CommandLine -notlike "*$alias*") {throw 'PID belongs to another process'}
        $slots=Invoke-RestMethod -Uri http://127.0.0.1:8199/slots -TimeoutSec 5
        if ($slots | Where-Object is_processing) {throw 'Rosetta busy'}
        Stop-Process -Id $processId
        Wait-Process -Id $processId -ErrorAction SilentlyContinue -Timeout 20
    }
    Remove-Item -LiteralPath $pidFile
}
function Start-LocalQwen {
    if (-not (Get-LocalHealth 8098)) {
        if ($QwenStart -notmatch '^/[A-Za-z0-9._/-]+$') {throw 'Invalid WSL launcher path'}
        Start-Process -WindowStyle Hidden -FilePath 'wsl.exe' -ArgumentList @('-d',$Distro,'--','bash',$QwenStart)
    }
    Wait-LocalModel 8098 $qwenId 200
}
if ($Action -eq 'status') {
    foreach ($port in 8098,8199) {
        $health=Get-LocalHealth $port
        [pscustomobject]@{Port=$port;Health=$health.status;Running=$health.running;Waiting=$health.waiting}
    }
    exit 0
}
if ($Action -eq 'stop-rosetta') {Stop-OwnRosetta; exit 0}
if ($Action -eq 'qwen') {Stop-OwnRosetta; Start-LocalQwen; exit 0}
if ($Profile -ne 'stock') {$alias+='-'+$Profile}
if (Get-LocalHealth 8199) {Wait-LocalModel 8199 $alias 5;exit 0}
if (-not (Test-Path -LiteralPath $exe) -or -not (Test-Path -LiteralPath $model)) {throw 'Run stage.py and stage.py runtime first'}
if ((Get-FileHash $model -Algorithm SHA256).Hash -ne '53a55493377ccb99b950be4fb516783576675c0fd994a600823baedb31b58cae') {throw 'Model hash mismatch'}
if (Get-NetTCPConnection -LocalPort 8199 -State Listen -ErrorAction SilentlyContinue) {throw 'Port 8199 already occupied'}
$old=Get-LocalHealth 8098
if ($old) {
    if ($old.model -ne $qwenId -or $old.running -ne $false -or $old.waiting -ne 0) {throw 'Qwen busy or unknown server'}
    wsl -d $Distro -- test -f $QwenStart
    if ($LASTEXITCODE) {throw 'Missing Qwen launcher'}
    $ids=@(wsl -d $Distro -- pgrep -x seppia-multi)
    if ($ids.Count -ne 1 -or $ids[0] -notmatch '^\d+$') {throw 'Ambiguous Seppia PID'}
    $seppiaId=[int]$ids[0]
    $cmd=wsl -d $Distro -- ps -ww -p $seppiaId -o args=
    if ($cmd -notlike "*seppia-multi serve*--port 8098 *--model-id $qwenId *") {throw 'Unexpected Seppia command'}
    $last=Get-LocalHealth 8098
    if ($last.model -ne $qwenId -or $last.running -ne $false -or $last.waiting -ne 0) {throw 'Qwen no longer idle'}
    wsl -d $Distro -- kill -TERM $seppiaId
    if ($LASTEXITCODE) {throw 'Could not stop Qwen'}
    Start-Sleep 5
}
try {
    $flags=@('-m',('"' + $model + '"'),'--host','127.0.0.1','--port','8199','--alias',$alias,
        '--ctx-size','32768','--parallel','1','--fit','off','--n-gpu-layers','all','--flash-attn','on',
        '--batch-size','512','--ubatch-size','128','--temp','0','--jinja','--no-ui','--no-mmproj','--no-context-shift','--slots')
    if ($Profile -eq 'dflash') {
        $draft=Join-Path $cache 'Inkling-2-Mini-DFlash2-Draft-Q8_0.gguf'
        if ((Get-FileHash $draft).Hash -ne 'fb1401ea63549d7f669d2b7a676ef364b09b6866464478d9303e333631a7b168') {throw 'Draft hash mismatch'}
        $flags+=@('-md',('"' + $draft + '"'),'--spec-type','draft-dflash2','--spec-draft-n-max',$DraftTokens)
    }
    if ($Profile -eq 'ngram') {$flags+=@('--spec-type','ngram-mod')}
    if ($Profile -eq 'batch') {
        $flags[([array]::IndexOf($flags,'--parallel') + 1)]='4'
        $flags[([array]::IndexOf($flags,'--ubatch-size') + 1)]='512'
    }
    $p=Start-Process -FilePath $exe -ArgumentList $flags -WorkingDirectory $cache -WindowStyle Hidden -PassThru -RedirectStandardOutput "$cache\server.out.log" -RedirectStandardError "$cache\server.err.log"
    $p.Id | Set-Content -LiteralPath $pidFile -Encoding ascii
    Wait-LocalModel 8199 $alias 240
} catch {
    if ($p -and -not $p.HasExited) {Stop-Process -Id $p.Id}
    if ($old) {Start-LocalQwen}
    throw
}
