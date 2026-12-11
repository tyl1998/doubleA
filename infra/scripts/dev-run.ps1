# =====================================================================
# dev-run.ps1 - one-shot dev environment starter (Windows / PowerShell)
#
# Windows counterpart of infra/scripts/dev-run.sh. Brings up a browser-
# usable dev environment in seven steps (each individually skippable):
#   1. dependency services postgres / redis / minio  (reuses dev-up.ps1)
#   2. db:deploy / db:seed / db:partitions          (all idempotent)
#   3. backend  (pnpm dev:backend -> tsx watch)      http://127.0.0.1:<BACKEND_PORT+1>
#   4. router gateway (pnpm router:dev)              http://127.0.0.1:<ROUTER_PORT | BACKEND_PORT>
#   5. frontend (pnpm dev:frontend -> vite)          http://localhost:5174
#   6. sandbox-host (P1-25b, ON by default)          http://127.0.0.1:<SANDBOX_HOST_PORT>
#   7. sandbox-builder (P1-25c, ON by default)       http://127.0.0.1:<SANDBOX_BUILDER_PORT>
#
# The gateway is ON by default so the browser traffic really goes through
# the router (sticky routing / instance discovery / load-aware) exactly like
# production nginx -> gateway. The backend therefore moves to the internal
# port BACKEND_PORT+1 and the Vite dev proxy targets the gateway.
# Use -NoGateway for the old single-process layout (frontend -> backend).
#
# 3-7 run in the background; logs -> .dev-logs/*.log ; pids -> .pids/*.pid
# (both directories are git-ignored).
#
# Stop:  powershell -ExecutionPolicy Bypass -File infra/scripts/dev-stop.ps1
#        powershell -ExecutionPolicy Bypass -File infra/scripts/dev-stop.ps1 -Infra
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File infra/scripts/dev-run.ps1
#   powershell -ExecutionPolicy Bypass -File infra/scripts/dev-run.ps1 -NoInfra
#   powershell -ExecutionPolicy Bypass -File infra/scripts/dev-run.ps1 -NoDb
#   powershell -ExecutionPolicy Bypass -File infra/scripts/dev-run.ps1 -NoInstall
#   powershell -ExecutionPolicy Bypass -File infra/scripts/dev-run.ps1 -NoGateway
#   powershell -ExecutionPolicy Bypass -File infra/scripts/dev-run.ps1 -WithHost
#   powershell -ExecutionPolicy Bypass -File infra/scripts/dev-run.ps1 -NoHost
#   powershell -ExecutionPolicy Bypass -File infra/scripts/dev-run.ps1 -WithBuilder
#   powershell -ExecutionPolicy Bypass -File infra/scripts/dev-run.ps1 -NoBuilder
#   powershell -ExecutionPolicy Bypass -File infra/scripts/dev-run.ps1 -Force
#   powershell -ExecutionPolicy Bypass -File infra/scripts/dev-run.ps1 -TimeoutSec 180
#
# P1-25 execution plane (2026-11-26): since e-4 the execution plane is fixed
# to host; sandbox-host is ON by default. -NoHost only makes sense when the
# host runs on another machine sharing the same Redis. sandbox-builder is ON
# by default (-NoBuilder skips it) and the backend is pointed at it when no
# SANDBOX_BUILDER_URL / SANDBOX_BUILDER_TARGETS is configured. The
# SANDBOX_EXECUTION / WORKSPACE_DATA_PLANE switches no longer exist.
#
# NOTE: ASCII-only on purpose - Windows PowerShell 5.1 reads .ps1 in the
#   system ANSI codepage unless a UTF-8 BOM is present. Keep comments/
#   messages ASCII (mirrors the other infra/*.ps1).
# =====================================================================

[CmdletBinding()]
param(
    [switch]$NoInfra,
    [switch]$NoDb,
    [switch]$NoInstall,
    [switch]$NoGateway,
    [switch]$WithHost,
    [switch]$NoHost,
    [switch]$WithBuilder,
    [switch]$NoBuilder,
    [switch]$Force,
    [int]$TimeoutSec = 90
)

$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$InfraDir  = Split-Path -Parent $ScriptDir
$RepoRoot  = Split-Path -Parent $InfraDir
$EnvFile   = Join-Path $InfraDir '.env'
$LogDir    = Join-Path $RepoRoot '.dev-logs'
$PidDir    = Join-Path $RepoRoot '.pids'

$FrontendPort = 5174
$BackendPort  = 13000   # infra/.env value; with the gateway on it is the GATEWAY port
$BackendInternalPort = $null
$GatewayPort = $null
$RouterDiscoverySec = '0'
$InfraReady   = $false

function Write-Step($msg) { Write-Host "`n=== $msg ===" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "  [OK] $msg" -ForegroundColor Green }
function Write-Warn2($msg){ Write-Host "  [!!] $msg" -ForegroundColor Yellow }
function Write-Info($msg) { Write-Host "  [--] $msg" -ForegroundColor DarkGray }
function Fail($msg) { Write-Host "`n[FAIL] $msg" -ForegroundColor Red; exit 1 }

function Get-EnvValue($key, $default) {
    if (-not (Test-Path $EnvFile)) { return $default }
    $lines = Get-Content $EnvFile
    $line = $lines | Where-Object { $_ -match "^\s*$key\s*=" } | Select-Object -First 1
    if (-not $line) { return $default }
    return ($line -replace "^\s*$key\s*=", '').Trim()
}

# Process environment wins over infra/.env, matching backend/router config and
# Node's --env-file semantics.
function Get-AnyValue($key, $default) {
    $v = [Environment]::GetEnvironmentVariable($key)
    if ($v) { return $v }
    return (Get-EnvValue $key $default)
}

function Test-HttpCode($url) {
    # Probe an HTTP endpoint with the .NET stack instead of curl.exe - curl.exe
    # is missing on some Windows builds (and in PowerShell 5.1 `curl` is an alias
    # for Invoke-WebRequest with incompatible args). Also bypass any system proxy
    # so localhost is always hit directly.
    try {
        $req = [System.Net.WebRequest]::Create($url)
        $req.Timeout = 3000
        $req.Proxy = [System.Net.GlobalProxySelection]::GetEmptyWebProxy()
        $resp = $req.GetResponse()
        $code = [string]$resp.StatusCode.value__
        $resp.Close()
        return $code
    } catch [System.Net.WebException] {
        if ($_.Exception.Response) {
            $c = [string]$_.Exception.Response.StatusCode.value__
            $_.Exception.Response.Close()
            return $c
        }
        return '000'
    } catch { return '000' }
}

function Get-HttpBody($url) {
    try {
        $req = [System.Net.WebRequest]::Create($url)
        $req.Timeout = 3000
        $req.Proxy = [System.Net.GlobalProxySelection]::GetEmptyWebProxy()
        $resp = $req.GetResponse()
        $reader = New-Object System.IO.StreamReader($resp.GetResponseStream())
        $body = $reader.ReadToEnd()
        $reader.Close(); $resp.Close()
        return $body
    } catch { return '' }
}

function Test-PortBusy($port) {
    $c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    return ($null -ne $c)
}

function Test-PortPids($port) {
    return (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
            Select-Object -ExpandProperty OwningProcess)
}

function Test-PidAlive($targetPid) {
    if (-not $targetPid) { return $false }
    $p = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
    return ($null -ne $p)
}

function Wait-Until($desc, $secs, $scriptBlock) {
    $i = 0
    while ($i -lt $secs) {
        if (& $scriptBlock) { return $true }
        Start-Sleep -Seconds 1
        $i++
    }
    Write-Warn2 "timeout waiting: $desc ($secs s)"
    return $false
}

function Test-BackendUp() {
    return ((Test-HttpCode "http://127.0.0.1:$BackendInternalPort/health") -eq '200')
}
function Test-GatewayUp() {
    return ((Test-HttpCode "http://127.0.0.1:$GatewayPort/router/health") -eq '200')
}
function Test-FrontendUp() {
    if ((Test-HttpCode "http://localhost:$FrontendPort/") -eq '200') { return $true }
    if ((Test-HttpCode "http://[::1]:$FrontendPort/") -eq '200') { return $true }
    return $false
}
function Test-HostUp() {
    return ((Test-HttpCode "http://${HostProbeHost}:${HostPort}/host/health") -eq '200')
}
function Test-BuilderUp() {
    return (Test-PortBusy $BuilderPort)
}

# launch pnpm <script> in the background, merging stdout+stderr into one log
# file and redirecting stdin from NUL (vite treats stdin EOF as Ctrl+D and exits).
# Start-Process cannot redirect BOTH streams to the SAME file, so we let cmd.exe
# perform the "2>&1" merge - this mirrors the bash script's >>log 2>&1.
#
# $envPairs: process-scoped overrides (name -> value), emitted as a chain of
# `set` statements before the command. This is how the backend is moved to BACKEND_PORT+1 and
# how the gateway gets ROUTER_PORT / ROUTER_UPSTREAMS: the repo's config loaders
# give the process environment priority over infra/.env.
function Start-BackgroundPnpm($scriptName, $logFile, $envPairs) {
    # Launch in a HIDDEN window (its own console) instead of -NoNewWindow.
    # -NoNewWindow shares the parent console, so a Ctrl+C in the parent terminal
    # hits this process too and cmd prompts "Terminate batch job (Y/N)?" - and
    # since stdin is NUL it can never answer, which looks like a hard hang.
    # cmd.exe metacharacters are escaped with ^ because Start-Process only
    # joins -ArgumentList and PowerShell would otherwise treat them literally.
    $sets = ''
    if ($envPairs) {
        foreach ($k in $envPairs.Keys) {
            $sets += "set `"$k=$($envPairs[$k])`" ^&^& "
        }
    }
    $cmd = "$sets pnpm $scriptName > `"$logFile`" 2^>^&1 ^< NUL"
    return (Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', $cmd `
                -WorkingDirectory $RepoRoot -WindowStyle Hidden -PassThru)
}

# P1-25: host / builder are standalone packages and do NOT load infra/.env
# themselves. Node --env-file supplies the file; $envPairs adds dev defaults
# (process environment still wins over the file).
function Start-BackgroundNode($entry, $logFile, $envPairs) {
    $sets = ''
    if ($envPairs) {
        foreach ($k in $envPairs.Keys) {
            $sets += "set `"$k=$($envPairs[$k])`" ^&^& "
        }
    }
    $cmd = "$sets node --env-file=`"$EnvFile`" --import tsx `"$entry`" > `"$logFile`" 2^>^&1 ^< NUL"
    return (Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', $cmd `
                -WorkingDirectory $RepoRoot -WindowStyle Hidden -PassThru)
}

# -- 0. preflight -----------------------------------------------------
Write-Step 'Preflight'

Set-Location $RepoRoot

# pnpm must be on PATH
$pnpmCmd = Get-Command pnpm -ErrorAction SilentlyContinue
if (-not $pnpmCmd) { Fail 'pnpm not found (install via corepack enable / npm i -g pnpm)' }
Write-Ok "pnpm $(pnpm --version)"

# Node >= 22 gate (Prisma 7 needs ESM-only deps; Node 20 breaks db:deploy)
$nodeVer = & node -v 2>$null
if (-not $nodeVer) { Fail 'node not found (this repo requires Node >=22). Use nvm/n: install 22 and switch.' }
$nodeMajor = [int]($nodeVer -replace '^v?(\d+).*', '$1')
if ($nodeMajor -lt 22) {
    Fail "Node too old: $nodeVer (requires >=22). Prisma 7 will crash with ERR_REQUIRE_ESM on db:deploy. Switch to 22 first."
}
Write-Ok "Node $nodeVer"

if (-not $NoInfra) {
    & docker version --format '{{.Server.Version}}' *> $null
    if ($LASTEXITCODE -ne 0) { Fail 'Docker engine unreachable. Start Docker Desktop first.' }
    Write-Ok 'Docker engine reachable'
}

if (-not (Test-Path $EnvFile)) {
    Fail "missing $EnvFile (copy from infra/.env.example and fill secrets; dev-up.ps1 can also scaffold it)"
}
Write-Ok "env file: $EnvFile"

$envPort = Get-EnvValue 'BACKEND_PORT' ''
if ($envPort) { $BackendPort = [int]$envPort }

# Gateway port: ROUTER_PORT from infra/.env when set (router:dev reads it too),
# otherwise BACKEND_PORT (the compose/dev.sh convention).
$routerPortEnv = Get-EnvValue 'ROUTER_PORT' ''
if ($NoGateway) {
    $GatewayPort = $null
    $BackendInternalPort = $BackendPort
    Write-Ok "backend port: $BackendInternalPort (from infra/.env; -NoGateway: frontend connects directly)"
} else {
    $GatewayPort = if ($routerPortEnv) { [int]$routerPortEnv } else { $BackendPort }
    $BackendInternalPort = $BackendPort + 1
    if ($BackendInternalPort -gt 65535) { Fail "BACKEND_PORT=$BackendPort is too large: the gateway layout needs +1 for the backend" }
    # Discovery is off by default in dev: the local Redis is often shared with a
    # deployed stack whose registrations (host.docker.internal:13000, other
    # machines) are not reachable from the host and would poison the upstream
    # table. Set DEV_ROUTER_DISCOVERY_SEC=10 in infra/.env to exercise discovery.
    $RouterDiscoverySec = Get-EnvValue 'DEV_ROUTER_DISCOVERY_SEC' '0'
    if (-not $RouterDiscoverySec) { $RouterDiscoverySec = '0' }
    Write-Ok "backend internal port: $BackendInternalPort (+1, gateway upstream)  gateway port: $GatewayPort"
    Write-Info "router discovery: ROUTER_DISCOVERY_SEC=$RouterDiscoverySec (0 = off; DEV_ROUTER_DISCOVERY_SEC=10 to enable)"
}
Write-Ok "frontend port: $FrontendPort (vite strictPort)"

# -- P1-25 execution plane: host / builder ---------------------------
# These packages do not load infra/.env themselves. Start them through
# Start-BackgroundNode (node --env-file) and add dev defaults here.
if ($WithHost -and $NoHost) { Fail '-WithHost and -NoHost cannot be combined' }
if ($WithBuilder -and $NoBuilder) { Fail '-WithBuilder and -NoBuilder cannot be combined' }
# e-4 removed SANDBOX_EXECUTION: the execution plane is always host, so the
# only question here is whether this dev stack starts the host itself.
$DoHost = if ($NoHost) { $false } else { $true }
$DoBuilder = if ($NoBuilder) { $false } else { $true }

$HostPort = [int](Get-AnyValue 'SANDBOX_HOST_PORT' '7300')
$BuilderPort = [int](Get-AnyValue 'SANDBOX_BUILDER_PORT' '7400')
if ($HostPort -le 0) { Fail "SANDBOX_HOST_PORT invalid: $HostPort" }
if ($BuilderPort -le 0) { Fail "SANDBOX_BUILDER_PORT invalid: $BuilderPort" }

$HostProbeHost = $null
$ReleaseFile = $null
$HostId = $null
$HostStateRoot = $null
$HostWorkspaceRoot = $null
$HostCallbackUrl = $null
$BuilderId = $null
$BuilderRuntimeContext = $null
$BuilderStateRoot = $null
$BuilderRegistry = $null

if ($DoHost) {
    # Containers must reach the host listener -> default to 0.0.0.0. The host
    # still advertises 127.0.0.1 to the local backend.
    $HostBind = Get-AnyValue 'SANDBOX_HOST_BIND' '0.0.0.0'
    if (-not $HostBind) { $HostBind = '0.0.0.0' }
    $HostProbeHost = if (@('0.0.0.0','::','[::]') -contains $HostBind) { '127.0.0.1' } else { $HostBind }
    if (@('127.0.0.1','localhost','::1') -contains $HostBind) {
        Write-Warn2 "SANDBOX_HOST_BIND=$HostBind : containers cannot reach the host API (use 0.0.0.0)"
    }
    $HostAdvertiseHost = Get-AnyValue 'SANDBOX_HOST_ADVERTISE_HOST' '127.0.0.1'
    if (-not $HostAdvertiseHost) { $HostAdvertiseHost = '127.0.0.1' }
    $HostId = Get-AnyValue 'SANDBOX_HOST_ID' ''
    if (-not $HostId) { $HostId = "$env:COMPUTERNAME-dev-host" }

    $HostStateRoot = Get-AnyValue 'SANDBOX_HOST_STATE_ROOT' ''
    if (-not $HostStateRoot) { $HostStateRoot = Join-Path (Join-Path $RepoRoot '.dev-data') 'sandbox-host' }
    $HostWorkspaceRoot = Get-AnyValue 'SANDBOX_HOST_WORKSPACE_ROOT' ''
    if (-not $HostWorkspaceRoot) { $HostWorkspaceRoot = Get-AnyValue 'WORKSPACE_ROOT' '' }
    if (-not $HostWorkspaceRoot) { $HostWorkspaceRoot = Join-Path $HostStateRoot 'workspaces' }

    $callbackPort = if ($GatewayPort) { $GatewayPort } else { $BackendInternalPort }
    $HostCallbackUrl = Get-AnyValue 'SANDBOX_HOST_CALLBACK_URL' ''
    if (-not $HostCallbackUrl) { $HostCallbackUrl = "http://127.0.0.1:$callbackPort" }

    # Different names: backend reads SANDBOX_RELEASE_FILE, host reads
    # SANDBOX_HOST_RELEASE_FILE. Resolve once and pass to both.
    $ReleaseFile = Get-AnyValue 'SANDBOX_HOST_RELEASE_FILE' ''
    if (-not $ReleaseFile) { $ReleaseFile = Get-AnyValue 'SANDBOX_RELEASE_FILE' '' }
    if (-not $ReleaseFile) {
        $stateRelease = Join-Path $HostStateRoot 'release.json'
        if (Test-Path $stateRelease) { $ReleaseFile = $stateRelease }
        else { $ReleaseFile = Join-Path (Join-Path $RepoRoot 'release-dist') 'release.json' }
    }

    $hostKey = Get-AnyValue 'SANDBOX_HOST_SIGNING_KEY' ''
    $hostKeyFile = Get-AnyValue 'SANDBOX_HOST_SIGNING_KEY_FILE' ''
    if (-not $hostKey -and -not $hostKeyFile) {
        Fail 'sandbox-host needs SANDBOX_HOST_SIGNING_KEY (or SANDBOX_HOST_SIGNING_KEY_FILE); configure infra/.env first'
    }
    if ($hostKeyFile -and -not (Test-Path $hostKeyFile)) { Fail "SANDBOX_HOST_SIGNING_KEY_FILE missing: $hostKeyFile" }
    if (-not (Test-Path $ReleaseFile)) {
        Fail "sandbox-host needs a signed release.json: $ReleaseFile not found (run pnpm release:build or set SANDBOX_RELEASE_FILE)"
    }
    New-Item -ItemType Directory -Force -Path $HostStateRoot | Out-Null
    New-Item -ItemType Directory -Force -Path $HostWorkspaceRoot | Out-Null
    if (Select-String -Path $ReleaseFile -SimpleMatch '"sameAs"' -Quiet) {
        Write-Warn2 'release.json still has placeholder sidecar digests (P1-25b-8) -> host will start ready=false; run pnpm release:build'
    }
    Write-Ok "sandbox-host: $HostId  port $HostPort  state=$HostStateRoot"
    Write-Ok "host callback -> $HostCallbackUrl"
}

if ($DoBuilder) {
    $BuilderBind = Get-AnyValue 'SANDBOX_BUILDER_BIND' '127.0.0.1'
    if (-not $BuilderBind) { $BuilderBind = '127.0.0.1' }
    $BuilderAdvertiseHost = Get-AnyValue 'SANDBOX_BUILDER_ADVERTISE_HOST' '127.0.0.1'
    if (-not $BuilderAdvertiseHost) { $BuilderAdvertiseHost = '127.0.0.1' }
    $BuilderId = Get-AnyValue 'SANDBOX_BUILDER_ID' ''
    if (-not $BuilderId) { $BuilderId = "$env:COMPUTERNAME-dev-builder" }

    $BuilderRuntimeContext = Get-AnyValue 'SANDBOX_BUILDER_RUNTIME_CONTEXT' ''
    if (-not $BuilderRuntimeContext) { $BuilderRuntimeContext = Join-Path (Join-Path $InfraDir 'sandbox') 'runtime' }
    $BuilderStateRoot = Get-AnyValue 'SANDBOX_BUILDER_STATE_ROOT' ''
    if (-not $BuilderStateRoot) { $BuilderStateRoot = Join-Path (Join-Path $RepoRoot '.dev-data') 'sandbox-builder' }

    # Push target: fall back to release.json build.registry (same source as the
    # host registry allowlist); no explicit value => the builder would push to
    # Docker Hub, which is never what a single-machine dev wants.
    $BuilderRegistry = Get-AnyValue 'SANDBOX_BUILDER_REGISTRY' ''
    if (-not $BuilderRegistry) {
        $builderRelease = if ($ReleaseFile) { $ReleaseFile } else { Join-Path (Join-Path $RepoRoot 'release-dist') 'release.json' }
        if (Test-Path $builderRelease) {
            try {
                $builderManifest = Get-Content -Raw $builderRelease | ConvertFrom-Json
                if ($builderManifest.build -and $builderManifest.build.registry) { $BuilderRegistry = [string]$builderManifest.build.registry }
            } catch { }
        }
    }
    if (-not $BuilderRegistry) {
        Write-Warn2 'builder has no registry (SANDBOX_BUILDER_REGISTRY empty and release.json has no build.registry)'
        Write-Warn2 '  -> builds will try Docker Hub; set localhost:5000 for single-machine dev'
    }

    $builderKey = Get-AnyValue 'SANDBOX_BUILDER_SIGNING_KEY' ''
    $builderKeyFile = Get-AnyValue 'SANDBOX_BUILDER_SIGNING_KEY_FILE' ''
    if (-not $builderKey -and -not $builderKeyFile) {
        $builderKey = 'dev-builder-secret'
        Write-Warn2 'SANDBOX_BUILDER_SIGNING_KEY not set -> using fixed dev key (local only; deployments must set it)'
    }
    if ($builderKeyFile -and -not (Test-Path $builderKeyFile)) { Fail "SANDBOX_BUILDER_SIGNING_KEY_FILE missing: $builderKeyFile" }
    if (-not (Test-Path (Join-Path $BuilderRuntimeContext 'Dockerfile'))) {
        Fail "builder runtime context unavailable: $BuilderRuntimeContext (missing Dockerfile)"
    }
    New-Item -ItemType Directory -Force -Path $BuilderStateRoot | Out-Null
    Write-Ok "sandbox-builder: $BuilderId  port $BuilderPort  context=$BuilderRuntimeContext"
}

if (-not $DoHost) {
    Write-Warn2 'sandbox-host skipped (-NoHost): only valid when the host runs elsewhere on the same Redis'
    Write-Warn2 'otherwise workspace tree / sandbox dispatch will fail with 502 (no usable sandbox host)'
}
if ($DoHost -or $DoBuilder) {
    & docker version --format '{{.Server.Version}}' *> $null
    if ($LASTEXITCODE -ne 0) { Fail 'Docker engine unreachable. Start Docker Desktop first.' }
}

$BasePorts = @($BackendInternalPort, $FrontendPort)
if ($GatewayPort) { $BasePorts += $GatewayPort }
if ($DoHost) {
    foreach ($p in $BasePorts) { if ($HostPort -eq $p) { Fail "SANDBOX_HOST_PORT=$HostPort conflicts with another dev port" } }
    if ($DoBuilder -and $HostPort -eq $BuilderPort) { Fail "SANDBOX_HOST_PORT and SANDBOX_BUILDER_PORT are both $HostPort" }
    Write-Ok "host port $HostPort is clear of business ports"
}
if ($DoBuilder) {
    foreach ($p in $BasePorts) { if ($BuilderPort -eq $p) { Fail "SANDBOX_BUILDER_PORT=$BuilderPort conflicts with another dev port" } }
    Write-Ok "builder port $BuilderPort is clear of business ports"
}

$BeExtra = @{}
if ($DoHost) {
    $containerBackendUrl = "http://host.docker.internal:$HostPort"
    $BeExtra['SANDBOX_RELEASE_FILE'] = $ReleaseFile
    $BeExtra['SANDBOX_BACKEND_URL'] = $containerBackendUrl
    Write-Info "container callback: SANDBOX_BACKEND_URL=$containerBackendUrl (host listener)"
}
if ($DoBuilder) {
    $builderUrlCfg = Get-AnyValue 'SANDBOX_BUILDER_URL' ''
    $builderTargetsCfg = Get-AnyValue 'SANDBOX_BUILDER_TARGETS' ''
    if (-not $builderUrlCfg -and -not $builderTargetsCfg) {
        $BeExtra['SANDBOX_BUILDER_ID'] = $BuilderId
        $BeExtra['SANDBOX_BUILDER_URL'] = "http://127.0.0.1:$BuilderPort"
        if ($builderKeyFile) { $BeExtra['SANDBOX_BUILDER_SIGNING_KEY_FILE'] = $builderKeyFile }
        elseif ($builderKey) { $BeExtra['SANDBOX_BUILDER_SIGNING_KEY'] = $builderKey }
        Write-Info "backend builder target: $BuilderId@http://127.0.0.1:$BuilderPort (process env)"
    } elseif ($builderTargetsCfg) {
        Write-Info "backend builder target from SANDBOX_BUILDER_TARGETS=$builderTargetsCfg"
    } else {
        Write-Info "backend builder target from SANDBOX_BUILDER_URL=$builderUrlCfg"
    }
}

if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir | Out-Null }
if (-not (Test-Path $PidDir)) { New-Item -ItemType Directory -Path $PidDir | Out-Null }

# -- already running? -------------------------------------------------
$already = $false
$bp = Join-Path $PidDir 'backend.pid'
$gp = Join-Path $PidDir 'gateway.pid'
$fp = Join-Path $PidDir 'frontend.pid'
if (Test-Path $bp) { $bpid = (Get-Content $bp -Raw).Trim(); if (Test-PidAlive $bpid) { Write-Warn2 "backend already running (pid $bpid)"; $already = $true } }
if (Test-Path $gp) { $gpid = (Get-Content $gp -Raw).Trim(); if (Test-PidAlive $gpid) { Write-Warn2 "gateway already running (pid $gpid)"; $already = $true } }
if (Test-Path $fp) { $fpid = (Get-Content $fp -Raw).Trim(); if (Test-PidAlive $fpid) { Write-Warn2 "frontend already running (pid $fpid)"; $already = $true } }
$hp = Join-Path $PidDir 'host.pid'
$builp = Join-Path $PidDir 'builder.pid'
if ($DoHost -and (Test-Path $hp)) { $hpid = (Get-Content $hp -Raw).Trim(); if (Test-PidAlive $hpid) { Write-Warn2 "sandbox-host already running (pid $hpid)"; $already = $true } }
if ($DoBuilder -and (Test-Path $builp)) { $bupid = (Get-Content $builp -Raw).Trim(); if (Test-PidAlive $bupid) { Write-Warn2 "sandbox-builder already running (pid $bupid)"; $already = $true } }
if ($already) {
    if ($Force) {
        Write-Info '-Force: stopping existing processes first'
        & $ScriptDir/dev-stop.ps1 -Force
        if ($LASTEXITCODE -ne 0) { Fail 'dev-stop.ps1 failed; clean up manually then retry' }
    } else {
        Fail "already running. To restart: dev-run.ps1 -Force (or run dev-stop.ps1 first)"
    }
}

# NOTE: the backend no longer listens on BACKEND_PORT directly when the
# gateway is on - that port belongs to the gateway.
$portsToCheck = @($BackendInternalPort)
if ($GatewayPort) { $portsToCheck += $GatewayPort }
$portsToCheck += $FrontendPort
if ($DoHost) { $portsToCheck += $HostPort }
if ($DoBuilder) { $portsToCheck += $BuilderPort }
foreach ($p in $portsToCheck) {
    if (Test-PortBusy $p) {
        $owners = (Test-PortPids $p) -join ','
        Write-Warn2 "port $p occupied by: $owners"
        Write-Warn2 "(frontend is strictPort; if occupied it exits immediately; gateway/backend occupied = another project or leftover)"
        Fail "port conflict; resolve the occupant first (or dev-stop.ps1 -Force)"
    }
}
Write-Ok "ports $($portsToCheck -join ' / ') free"

# -- dependency install (first time) ----------------------------------
if (-not $NoInstall -and -not (Test-Path (Join-Path $RepoRoot 'node_modules'))) {
    Write-Step 'Installing dependencies (first time; node_modules missing)'
    Write-Info 'output is verbose; writing to .dev-logs/install.log, printing tail on failure'
    & pnpm install *> (Join-Path $LogDir 'install.log')
    if ($LASTEXITCODE -ne 0) {
        Get-Content (Join-Path $LogDir 'install.log') -Tail 20 | Write-Host
        Fail "pnpm install failed; full log: $LogDir/install.log"
    }
    Write-Ok 'dependencies installed'
} else {
    Write-Info 'dependencies already present (skipping pnpm install; use pnpm install to force)'
}

# -- 1. dependency services -------------------------------------------
if (-not $NoInfra) {
    Write-Step '1. dependency services postgres / redis / minio'
    $upArgs = @{}
    & docker image inspect 'doubulea/postgres:pg16-vector-bigm' *> $null
    if ($LASTEXITCODE -eq 0) { $upArgs['NoBuild'] = $true; Write-Info 'PG image exists -> skip rebuild (rebuild with: pnpm infra:build)' }
    $upArgs['TimeoutSec'] = $TimeoutSec
    & $ScriptDir/dev-up.ps1 @upArgs
    if ($LASTEXITCODE -ne 0) { Fail 'dev-up.ps1 failed; see output above' }
    $InfraReady = $true
} else {
    Write-Step '1. dependency services'
    Write-Info 'skipped (-NoInfra) -- make sure pg/redis/minio are already running, or 2/3 will fail'
}

# -- 2. db:deploy / db:seed / db:partitions --------------------------
if (-not $NoDb) {
    Write-Step '2. db:deploy / db:seed / db:partitions (idempotent)'
    Write-Info 'db:deploy (apply existing migrations, no diff)'
    & pnpm db:deploy *> (Join-Path $LogDir 'db.log')
    if ($LASTEXITCODE -ne 0) {
        Get-Content (Join-Path $LogDir 'db.log') -Tail 20 | Write-Host
        Fail "pnpm db:deploy failed; full log: $LogDir/db.log"
    }
    Write-Ok 'migrations applied'

    Write-Info 'db:seed (idempotent: existing accounts are skipped, never re-hashed)'
    & pnpm db:seed *> (Join-Path $LogDir 'seed.log')
    if ($LASTEXITCODE -ne 0) {
        Get-Content (Join-Path $LogDir 'seed.log') -Tail 20 | Write-Host
        Write-Warn2 'common cause: backend/generated/prisma is half-generated (last prisma generate interrupted)'
        Write-Warn2 '  fix: rm -rf backend/generated/prisma; pnpm db:generate; rerun this script'
        Fail "pnpm db:seed failed; full log: $LogDir/seed.log"
    }
    Write-Ok 'seed done'
    $seedLog = Join-Path $LogDir 'seed.log'
    $seedHits = Get-Content $seedLog | Where-Object { $_ -match 'admin|member|password' } | Select-Object -First 4
    if ($seedHits) {
        Write-Warn2 "initial passwords print only once -> $seedLog (do not lose them!)"
        $seedHits | ForEach-Object { Write-Host "      $_" -ForegroundColor DarkGray }
    }

    Write-Info 'db:partitions (monthly partition rollover for messages / usage_records)'
    & pnpm db:partitions *> (Join-Path $LogDir 'partitions.log')
    if ($LASTEXITCODE -eq 0) { Write-Ok 'partitions rolled' }
    else { Write-Warn2 "partition rollover failed (non-fatal; only blows up on cross-month writes): $LogDir/partitions.log" }
} else {
    Write-Step '2. db:deploy / db:seed'
    Write-Info 'skipped (-NoDb)'
}

# -- 3. backend -------------------------------------------------------
Write-Step "3. backend (tsx watch) -> http://127.0.0.1:$BackendInternalPort"
$backendLog = Join-Path $LogDir 'backend.log'

# Instance identity: the default is os.hostname(), and a deployed backend on
# the same host already holds cp:instance:<controlPlaneId> (claim on startup),
# which would make the dev backend refuse to start. Use a "-dev" suffix unless
# infra/.env pins SANDBOX_INSTANCE_ID. The advertise address must point at the
# real (internal) port - the default is hostname:BACKEND_PORT, i.e. the gateway.
$instEnv = Get-EnvValue 'SANDBOX_INSTANCE_ID' ''
$backendInstanceId = if ($instEnv) { $instEnv } else { "$env:COMPUTERNAME-dev" }
$advEnv = Get-EnvValue 'SANDBOX_INSTANCE_ADVERTISE_ADDR' ''
$advHost = if ($advEnv) { ($advEnv -split ':')[0] } else { $env:COMPUTERNAME }
$backendAdvertise = "${advHost}:${BackendInternalPort}"

$beEnv = @{
    'BACKEND_PORT'                      = "$BackendInternalPort"
    'SANDBOX_INSTANCE_ID'               = $backendInstanceId
    'SANDBOX_INSTANCE_ADVERTISE_ADDR'   = $backendAdvertise
}
if ($BeExtra) { foreach ($k in $BeExtra.Keys) { $beEnv[$k] = $BeExtra[$k] } }
$beProc = Start-BackgroundPnpm 'dev:backend' $backendLog $beEnv
$backendPid = $beProc.Id
Set-Content -Path $bp -Value $backendPid
Write-Info "started in background (pid $backendPid, log $backendLog)"
Write-Info "listening on port $BackendInternalPort; instance $backendInstanceId advertises $backendAdvertise"

if (Wait-Until 'backend /health = 200' $TimeoutSec { Test-BackendUp }) {
    Write-Ok "backend ready -- http://127.0.0.1:$BackendInternalPort/health"
} else {
    Write-Host "`n--- backend.log tail ---" -ForegroundColor DarkGray
    Get-Content $backendLog -Tail 25 | Write-Host
    Write-Host ''
    Fail "backend did not come up within $TimeoutSec s (config validation failed? see log above)"
}

# -- 4. router gateway ------------------------------------------------
if ($GatewayPort) {
    Write-Step "4. router gateway (tsx) -> http://127.0.0.1:$GatewayPort"
    $gatewayLog = Join-Path $LogDir 'gateway.log'
    # Same overrides compose uses: port + static upstream = this machine's backend.
    # Discovery is pinned explicitly (dev default 0) so a shared Redis registry
    # with unreachable deployed instances cannot poison the upstream table.
    $gwEnv = @{
        'ROUTER_HOST'          = '127.0.0.1'
        'ROUTER_PORT'          = "$GatewayPort"
        'ROUTER_UPSTREAMS'     = "127.0.0.1:$BackendInternalPort"
        'ROUTER_CONTROLLER_TARGET' = "127.0.0.1:$BackendInternalPort"
        'ROUTER_DISCOVERY_SEC' = $RouterDiscoverySec
        'BACKEND_PORT'         = "$BackendInternalPort"
    }
    $gwProc = Start-BackgroundPnpm 'router:dev' $gatewayLog $gwEnv
    $gatewayPid = $gwProc.Id
    Set-Content -Path $gp -Value $gatewayPid
    Write-Info "started in background (pid $gatewayPid, log $gatewayLog)"
    Write-Info "ROUTER_UPSTREAMS=127.0.0.1:$BackendInternalPort (static seed)"

    if (Wait-Until "gateway $GatewayPort /router/health = 200" $TimeoutSec { Test-GatewayUp }) {
        Write-Ok "gateway ready -- http://127.0.0.1:$GatewayPort/router/health (gateway self-probe; /health forwards to backend)"
    } else {
        Write-Host "`n--- gateway.log tail ---" -ForegroundColor DarkGray
        Get-Content $gatewayLog -Tail 25 | Write-Host
        Write-Host ''
        Write-Warn2 "backend is up and still running in background (pid $((Get-Content $bp -Raw).Trim()))"
        Write-Warn2 "to tear everything down: powershell -ExecutionPolicy Bypass -File infra/scripts/dev-stop.ps1"
        Fail "gateway did not come up within $TimeoutSec s ($GatewayPort occupied / ROUTER_* invalid? see log above)"
    }
} else {
    Write-Step '4. router gateway'
    Write-Info 'skipped (-NoGateway) -- frontend connects to the backend directly; routing/sticky layer not exercised'
}

# -- 5. frontend ------------------------------------------------------
# Dev proxy target: the gateway when on (browser traffic really goes through
# it, the same shape as nginx -> gateway in production), else the backend.
$proxyPort = if ($GatewayPort) { $GatewayPort } else { $BackendInternalPort }
Write-Step "5. frontend (vite) -> http://localhost:$FrontendPort"
$frontendLog = Join-Path $LogDir 'frontend.log'
$feEnv = @{ 'VITE_DEV_PROXY_TARGET' = "http://127.0.0.1:$proxyPort" }
$feProc = Start-BackgroundPnpm 'dev:frontend' $frontendLog $feEnv
$frontendPid = $feProc.Id
Set-Content -Path $fp -Value $frontendPid
Write-Info "started in background (pid $frontendPid, log $frontendLog)"
Write-Info "VITE_DEV_PROXY_TARGET=http://127.0.0.1:$proxyPort (without it vite silently proxies to another project)"

if (Wait-Until 'frontend 5174 reachable' $TimeoutSec { Test-FrontendUp }) {
    Write-Ok "frontend ready -- http://localhost:$FrontendPort/"
} else {
    Write-Host "`n--- frontend.log tail ---" -ForegroundColor DarkGray
    Get-Content $frontendLog -Tail 25 | Write-Host
    Write-Host ''
    Write-Warn2 "backend/gateway are up and still running in background"
    Write-Warn2 "to tear everything down: powershell -ExecutionPolicy Bypass -File infra/scripts/dev-stop.ps1"
    Fail "frontend did not come up within $TimeoutSec s (5174 occupied / deps missing? see log above)"
}

# -- 6. sandbox-host (P1-25b) -----------------------------------------
if ($DoHost) {
    Write-Step "6. sandbox-host (P1-25b) -> http://127.0.0.1:$HostPort"
    $hostLog = Join-Path $LogDir 'host.log'
    # host registry allowlist: repo hosts from the manifest (dev is usually localhost:5000).
    # Empty => artifacts pull fails with registry-not-allowed and the host never becomes ready.
    $HostRegistries = Get-AnyValue 'HOST_ALLOWED_REGISTRIES' ''
    if (-not $HostRegistries -and (Test-Path $ReleaseFile)) {
        try {
            $manifest = Get-Content $ReleaseFile -Raw | ConvertFrom-Json
            $repos = @()
            if ($manifest.build -and $manifest.build.repos) {
                $repos += @($manifest.build.repos.PSObject.Properties | ForEach-Object { $_.Value })
            }
            if ($manifest.sandbox -and $manifest.sandbox.base -and $manifest.sandbox.base.repo) { $repos += $manifest.sandbox.base.repo }
            if ($manifest.sandbox -and $manifest.sandbox.toolbox -and $manifest.sandbox.toolbox.repo) { $repos += $manifest.sandbox.toolbox.repo }
            $HostRegistries = (@($repos | Where-Object { $_ } | ForEach-Object { ($_ -replace '^https?://','').Split('/')[0] } | Select-Object -Unique) -join ',')
            if ($HostRegistries) { Write-Info "host registry allowlist (dev default from release.json): $HostRegistries" }
        } catch { }
    }
    # Host platform: running from source on Windows/macOS makes Node report win32/darwin,
    # but containers and the manifest are linux/<arch>. Without this every runtime variant
    # is skipped as "platform not covered" (0/N) and scheduling never treats the host as a match.
    # Prefer the manifest's single platform; otherwise use the docker engine and normalize
    # (Apple Silicon reports linux/aarch64 while the manifest says linux/arm64).
    $HostPlatform = Get-AnyValue 'SANDBOX_HOST_PLATFORM' ''
    if (-not $HostPlatform -and (Test-Path $ReleaseFile)) {
        try {
            $manifestPlatforms = @((Get-Content $ReleaseFile -Raw | ConvertFrom-Json).platforms | Where-Object { $_ })
            if ($manifestPlatforms.Count -eq 1) { $HostPlatform = [string]$manifestPlatforms[0] }
        } catch { }
    }
    if (-not $HostPlatform) {
        $HostPlatform = ([string](& docker info --format '{{.OSType}}/{{.Architecture}}' 2>$null)).Trim()
        if ($HostPlatform) {
            $HostPlatform = $HostPlatform -replace '/aarch64$','/arm64' -replace '/x86_64$','/amd64'
        }
    }
    if ($HostPlatform) { Write-Info "host platform (dev default): $HostPlatform" }
    $hostEnv = @{
        'SANDBOX_HOST_ID'              = $HostId
        'SANDBOX_HOST_PORT'            = "$HostPort"
        'SANDBOX_HOST_BIND'            = $HostBind
        'SANDBOX_HOST_ADVERTISE_HOST'  = $HostAdvertiseHost
        'SANDBOX_HOST_PLATFORM'        = $HostPlatform
        'SANDBOX_HOST_STATE_ROOT'      = $HostStateRoot
        'SANDBOX_HOST_WORKSPACE_ROOT'  = $HostWorkspaceRoot
        'SANDBOX_HOST_CALLBACK_URL'    = $HostCallbackUrl
        'SANDBOX_HOST_RELEASE_FILE'    = $ReleaseFile
        'HOST_ALLOWED_REGISTRIES'      = $HostRegistries
        'HOST_DOCKER_BIN'              = 'docker'
    }
    $hostEntry = Join-Path (Join-Path $RepoRoot 'sandbox-host') 'src/main.ts'
    $hostProc = Start-BackgroundNode $hostEntry $hostLog $hostEnv
    $hostPid = $hostProc.Id
    Set-Content -Path $hp -Value $hostPid
    Write-Info "started in background (pid $hostPid, log $hostLog)"
    Write-Info "state=$HostStateRoot workspace=$HostWorkspaceRoot callback=$HostCallbackUrl"

    if (Wait-Until 'sandbox-host /host/health = 200' $TimeoutSec { Test-HostUp }) {
        $hostHealth = Get-HttpBody "http://${HostProbeHost}:${HostPort}/host/health"
        if ($hostHealth -match '"ready"\s*:\s*true') {
            Write-Ok "sandbox-host ready (ready=true) -- http://127.0.0.1:$HostPort/host/health"
        } else {
            Write-Warn2 'sandbox-host is up but ready=false (artifacts / sidecars / runtime missing; see .dev-logs/host.log)'
            if ($hostHealth) { Write-Host "      $($hostHealth.Substring(0, [Math]::Min(300, $hostHealth.Length)))" -ForegroundColor DarkGray }
        }
    } else {
        Write-Host "`n--- host.log tail ---" -ForegroundColor DarkGray
        Get-Content $hostLog -Tail 25 | Write-Host
        Write-Host ''
        Write-Warn2 "backend/gateway/frontend are up and still running in background"
        Write-Warn2 "to tear everything down: powershell -ExecutionPolicy Bypass -File infra/scripts/dev-stop.ps1"
        Fail "sandbox-host did not come up within $TimeoutSec s (release.json / key / port / state dir? see log above)"
    }
} else {
    Write-Step '6. sandbox-host'
    Write-Info 'skipped (-NoHost: only valid when the host runs elsewhere on the same Redis)'
}

# -- 7. sandbox-builder (P1-25c) --------------------------------------
if ($DoBuilder) {
    Write-Step "7. sandbox-builder (P1-25c) -> http://127.0.0.1:$BuilderPort"
    $builderLog = Join-Path $LogDir 'builder.log'
    $builderEnv = @{
        'SANDBOX_BUILDER_ID'              = $BuilderId
        'SANDBOX_BUILDER_PORT'            = "$BuilderPort"
        'SANDBOX_BUILDER_BIND'            = $BuilderBind
        'SANDBOX_BUILDER_ADVERTISE_HOST'  = $BuilderAdvertiseHost
        'SANDBOX_BUILDER_RUNTIME_CONTEXT' = $BuilderRuntimeContext
        'SANDBOX_BUILDER_STATE_ROOT'      = $BuilderStateRoot
        'SANDBOX_BUILDER_REGISTRY'        = $BuilderRegistry
        'SANDBOX_BUILDER_DOCKER_BIN'      = 'docker'
    }
    if ($builderKeyFile) { $builderEnv['SANDBOX_BUILDER_SIGNING_KEY_FILE'] = $builderKeyFile }
    else { $builderEnv['SANDBOX_BUILDER_SIGNING_KEY'] = $builderKey }
    $builderEntry = Join-Path (Join-Path $RepoRoot 'sandbox-builder') 'src/main.ts'
    $builderProc = Start-BackgroundNode $builderEntry $builderLog $builderEnv
    $builderPid = $builderProc.Id
    Set-Content -Path $builp -Value $builderPid
    Write-Info "started in background (pid $builderPid, log $builderLog)"
    Write-Info "runtime context=$BuilderRuntimeContext state=$BuilderStateRoot"

    if (Wait-Until "sandbox-builder $BuilderPort listening" $TimeoutSec { Test-BuilderUp }) {
        Write-Ok "sandbox-builder ready (TCP $BuilderPort)"
    } else {
        Write-Host "`n--- builder.log tail ---" -ForegroundColor DarkGray
        Get-Content $builderLog -Tail 25 | Write-Host
        Write-Host ''
        Write-Warn2 "backend/gateway/frontend are up and still running in background"
        Write-Warn2 "to tear everything down: powershell -ExecutionPolicy Bypass -File infra/scripts/dev-stop.ps1"
        Fail "sandbox-builder did not come up within $TimeoutSec s (key / runtime context / port? see log above)"
    }
} else {
    Write-Step '7. sandbox-builder'
    Write-Info 'skipped (default off; use -WithBuilder for local runtime builds)'
}

# -- summary ----------------------------------------------------------
Write-Step 'Ready'
$pgPort    = Get-EnvValue 'POSTGRES_PORT' '5432'
$redisPort = Get-EnvValue 'REDIS_PORT' '6379'
$minioApi  = Get-EnvValue 'MINIO_API_PORT' '9000'
Write-Host "  PostgreSQL    127.0.0.1:$pgPort" -ForegroundColor DarkGray
Write-Host "  Redis         127.0.0.1:$redisPort" -ForegroundColor DarkGray
Write-Host "  MinIO API     127.0.0.1:$minioApi" -ForegroundColor DarkGray
Write-Host "  backend       http://127.0.0.1:$BackendInternalPort" -ForegroundColor DarkGray
if ($GatewayPort) {
    Write-Host "  gateway       http://127.0.0.1:$GatewayPort (/api goes through here)" -ForegroundColor DarkGray
} else {
    Write-Host "  gateway       -- (-NoGateway: frontend connects to the backend directly)" -ForegroundColor DarkGray
}
Write-Host "  frontend      http://localhost:$FrontendPort/" -ForegroundColor Green
if ($DoHost) {
    Write-Host "  sandbox host  http://127.0.0.1:$HostPort ($HostId)" -ForegroundColor DarkGray
}
if ($DoBuilder) {
    Write-Host "  builder       http://127.0.0.1:$BuilderPort ($BuilderId)" -ForegroundColor DarkGray
}
Write-Host "`n  logs    tail -f .dev-logs/backend.log   /   tail -f .dev-logs/gateway.log   /   tail -f .dev-logs/frontend.log" -ForegroundColor DarkGray
if ($DoHost) { Write-Host "          tail -f .dev-logs/host.log" -ForegroundColor DarkGray }
if ($DoBuilder) { Write-Host "          tail -f .dev-logs/builder.log" -ForegroundColor DarkGray }
Write-Host "  accounts admin / member (initial password in .dev-logs/seed.log; both force-reset on first login)" -ForegroundColor DarkGray
Write-Host "  stop    powershell -ExecutionPolicy Bypass -File infra/scripts/dev-stop.ps1" -ForegroundColor DarkGray
Write-Host "  hint    proxy misconfigured? curl.exe -s --noproxy '*' http://localhost:$FrontendPort/api/auth/me should return this project's 401 envelope" -ForegroundColor DarkGray
if ($GatewayPort) {
    Write-Host "  hint    which upstreams the gateway sees: curl.exe -s --noproxy '*' http://127.0.0.1:$GatewayPort/router/health" -ForegroundColor DarkGray
}
if ($InfraReady -and -not $DoHost) {
    Write-Host "  note    no host in this run: workspace tree / sandbox dispatch have no execution plane (confirm a host runs elsewhere on the same Redis)" -ForegroundColor Yellow
}
if ($DoHost) {
    Write-Host "  note    host dispatch needs the toolbox/agent/runtime/sidecar digests in release.json to be pullable; ready=false -> tail -f .dev-logs/host.log" -ForegroundColor Yellow
}
Write-Host ''
