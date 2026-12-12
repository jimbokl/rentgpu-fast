# Windows + WSL2 preset. Do not stop any server without checking its identity first.
param(
    [ValidateSet('status','rosetta','qwen','stop-rosetta')][string]$Action='status',
    [ValidateSet('stock','direct','dflash','batch','ngram','seppia','deep','long','native','native-int8','seppia-int8')][string]$Profile='stock',
    [ValidateRange(1,7)][int]$DraftTokens=7,
    [ValidateSet('seal2','int8','bf16')][string]$KV='seal2',
    [ValidateRange(128,8192)][int]$Prefill=1024,
    [ValidateRange(8192,98304)][int]$Context=32768,
    [string]$Distro='Ubuntu-24.04',
    [string]$QwenStart='/opt/astra-3090/runtime/start-s4.sh'
)
$ErrorActionPreference='Stop'
Set-Location -LiteralPath $PSScriptRoot
$cache=Join-Path $PSScriptRoot 'cache'
$null=New-Item -ItemType Directory -Force -Path $cache
$pidFile=Join-Path $cache 'llama.pid'
$exe=Join-Path $cache 'llama\llama-server.exe'
$native=Join-Path $cache 'build\seppia.exe'
$model=Join-Path $cache 'rosetta-inkling2-mini-Q5_K_M.gguf'
$alias='rosetta-inkling2-mini-q5-k-m'
$qwenId='qwen4-35b-a3b-abliterated-q3-strata-1m'
$autoQwenStart=-not $PSBoundParameters.ContainsKey('QwenStart')
function Get-LocalHealth([int]$Port) {
    try { Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 3 }
    catch { return $null }
}
function Test-ModelFile {
    $file=Get-Item -LiteralPath $model
    $digest='53a55493377ccb99b950be4fb516783576675c0fd994a600823baedb31b58cae'
    $stamp=Join-Path $cache 'model.stamp'
    $key="$digest $($file.Length) $($file.LastWriteTimeUtc.Ticks) $($file.CreationTimeUtc.Ticks)"
    if ((Test-Path -LiteralPath $stamp) -and (Get-Content -LiteralPath $stamp) -eq $key) {return}
    if ((Get-FileHash -LiteralPath $model -Algorithm SHA256).Hash -ne $digest) {throw 'Model hash mismatch'}
    Set-Content -LiteralPath $stamp -Value $key -Encoding ascii
}
function Wait-LocalModel([int]$Port,[string]$Name,[int]$Seconds,$Child=$null) {
    $end=(Get-Date).AddSeconds($Seconds)
    do {
        if ($Child -and $Child.HasExited) {throw "Server on port $Port exited before readiness. See RETEST/cache logs."}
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
    $response=Get-LocalHealth 8199
    if ($response.model -like 'rosetta-seppia-*') {
        wsl -d $Distro -- bash engine.sh stop
        if ($LASTEXITCODE) {throw 'Cannot stop the Seppia server safely'}
        return
    }
    if (-not (Test-Path -LiteralPath $pidFile)) {
        if ($response) {throw 'Port 8199 already in use'}
        return
    }
    $processId=[int](Get-Content -LiteralPath $pidFile -Raw)
    $proc=Get-CimInstance Win32_Process -Filter "ProcessId=$processId"
    if ($proc) {
        if ($proc.ExecutablePath -eq $native -and $proc.CommandLine -like "*rosetta-win-native-*") {
            if ($response.model -notlike 'rosetta-win-native-*' -or $response.running -ne $false -or $response.waiting -ne 0) {throw 'Cannot confirm idle native server'}
        } else {
            if ($proc.ExecutablePath -ne $exe -or $proc.CommandLine -notlike "*rosetta-inkling2-mini-q5-k-m*") {throw 'PID belongs to another process'}
            $slots=Invoke-RestMethod -Uri http://127.0.0.1:8199/slots -TimeoutSec 5
            if ($slots | Where-Object is_processing) {throw 'Rosetta busy'}
        }
        Stop-Process -Id $processId
        Wait-Process -Id $processId -ErrorAction SilentlyContinue -Timeout 20
    }
    Remove-Item -LiteralPath $pidFile
}
function Start-LocalQwen {
    if (-not (Get-LocalHealth 8098)) {
        if ($autoQwenStart) {
            $optimized='/opt/retest-qwen/active/start.sh'
            wsl -d $Distro -- test -f $optimized
            if ($LASTEXITCODE -eq 0) { $QwenStart=$optimized }
        }
        if ($QwenStart -notmatch '^/[A-Za-z0-9._/-]+$') {throw 'Invalid WSL launcher path'}
        $child=Start-Process -WindowStyle Hidden -WorkingDirectory $PSScriptRoot -FilePath 'wsl.exe' -ArgumentList @('-d',$Distro,'--','bash','retry-cuda.sh','qwen',$QwenStart) -PassThru -RedirectStandardError "$cache\qwen-start.err" -RedirectStandardOutput "$cache\qwen-start.log"
    }
    Wait-LocalModel 8098 $qwenId 200 $child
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
if ($Profile -in 'native-int8','seppia-int8') {
    $Profile=$Profile.Split('-')[0]
    $KV='int8'
    $Context=16384
    $Prefill=2048
    $DraftTokens=7
}
if ($Profile -eq 'deep') {$Profile='seppia';$Context=98304}
if ($Profile -eq 'long') {$Context=81920}
# Inkling prefill uses at most 64 tiles of 64 rows, including a 1024-row window.
if ($Profile -in 'native','seppia' -and $Prefill -gt 3072) {throw 'Inkling prefill must be <= 3072'}
if ($Profile -eq 'seppia') {
    $alias="rosetta-seppia-native-$KV-d$DraftTokens"
    if ($Context -ne 32768) {$alias+="-c$Context"}
}
elseif ($Profile -eq 'native') {$alias="rosetta-win-native-$KV-d$DraftTokens-c$Context"}
elseif ($Profile -ne 'stock') {$alias+='-'+$Profile}
if (Get-LocalHealth 8199) {Wait-LocalModel 8199 $alias 5;exit 0}
if ($Profile -eq 'seppia') {
    wsl -d $Distro -- bash engine.sh preflight
    if ($LASTEXITCODE) {throw 'Run engine.sh build, draft and stage first'}
} elseif ($Profile -eq 'native') {
    if (-not (Test-Path -LiteralPath $native)) {throw 'Run python stage.py native and build-native.cmd first'}
    Test-ModelFile
    $draftFolder=Join-Path $cache 'dflash2'
    if ((Get-FileHash "$draftFolder\model.safetensors").Hash -ne '217980ab00d116693fa5946df7bbfd967caf5fac1f529afd541fbd470ddb54ee') {throw 'Draft mismatch'}
} else {
    if (-not (Test-Path -LiteralPath $exe) -or -not (Test-Path -LiteralPath $model)) {throw 'Run stage.py and stage.py runtime first'}
    Test-ModelFile
    if ($Profile -ne 'stock') {
        python stage.py template
        if ($LASTEXITCODE) {throw 'Failed to prepare text-channel template'}
    }
    if ($Profile -in 'dflash','long') {
        $draft=Join-Path $cache 'Inkling-2-Mini-DFlash2-Draft-Q8_0.gguf'
        if ((Get-FileHash $draft).Hash -ne 'fb1401ea63549d7f669d2b7a676ef364b09b6866464478d9303e333631a7b168') {throw 'Draft hash mismatch'}
    }
}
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
$p=$null
try {
    if ($Profile -eq 'seppia') {
        $p=Start-Process -FilePath 'wsl.exe' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -ArgumentList @('-d',$Distro,'--','bash','retry-cuda.sh','rosetta','native',$KV,$DraftTokens,$Context,$Prefill) -RedirectStandardOutput "$cache\engine-start.log" -RedirectStandardError "$cache\engine-start.err"
        Wait-LocalModel 8199 $alias 300 $p
        exit 0
    }
    if ($Profile -eq 'native') {
        $argsWin=@('serve',('"' + $model + '"'),'--model-id',$alias,'--host','127.0.0.1','--port','8199',
            '--ctx',$Context,'--no-vision','--embed-host','--quant',"kv=$KV,dense=int8,draft=int8",
            '--temperature','0','--kv-host-budget','off','--kv-disk','off','--no-kv-grow',
            '--prefill-chunk',$Prefill,'--drafter','dflash2','--drafter-path',('"' + $draftFolder + '"'),'--draft-tokens',$DraftTokens)
        $p=Start-Process -FilePath $native -ArgumentList $argsWin -WorkingDirectory $cache -WindowStyle Hidden -PassThru -RedirectStandardOutput "$cache\native.out.log" -RedirectStandardError "$cache\native.err.log"
        $p.Id | Set-Content -LiteralPath $pidFile -Encoding ascii
        Wait-LocalModel 8199 $alias 300 $p
        exit 0
    }
    $flags=@('-m',('"' + $model + '"'),'--host','127.0.0.1','--port','8199','--alias',$alias,
        '--ctx-size',$Context,'--parallel','1','--fit','off','--n-gpu-layers','all','--flash-attn','on',
        '--batch-size','512','--ubatch-size','128','--temp','0','--jinja','--no-ui','--no-mmproj','--no-context-shift','--slots')
    if ($Profile -ne 'stock') {
        $template=Join-Path $cache 'direct.jinja'
        $flags+=@('--chat-template-file',('"' + $template + '"'))
        $flags[([array]::IndexOf($flags,'--ubatch-size') + 1)]='512'
    }
    if ($Profile -in 'dflash','long') {
        $flags+=@('-md',('"' + $draft + '"'),'--spec-type','draft-dflash2','--spec-draft-n-max',$DraftTokens)
    }
    if ($Profile -eq 'long') {
        $flags+=@('--cache-type-k','q8_0','--cache-type-v','q8_0','--reasoning-budget','65000')
    }
    if ($Profile -eq 'ngram') {$flags+=@('--spec-type','ngram-mod')}
    if ($Profile -eq 'batch') {
        $flags[([array]::IndexOf($flags,'--parallel') + 1)]='4'
        $flags[([array]::IndexOf($flags,'--ubatch-size') + 1)]='512'
    }
    $p=Start-Process -FilePath $exe -ArgumentList $flags -WorkingDirectory $cache -WindowStyle Hidden -PassThru -RedirectStandardOutput "$cache\server.out.log" -RedirectStandardError "$cache\server.err.log"
    $p.Id | Set-Content -LiteralPath $pidFile -Encoding ascii
    Wait-LocalModel 8199 $alias 240 $p
} catch {
    if ($p -and -not $p.HasExited) {Stop-Process -Id $p.Id}
    if ($old) {Start-LocalQwen}
    throw
}
