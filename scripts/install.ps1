[CmdletBinding()]
param(
    [string]$Project,
    [ValidatePattern('^[A-Za-z0-9_-]+$')][string]$Profile = 'desktop',
    [string]$DshCli = $env:DSH_CLI,
    [string]$Archive
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $Archive) {
    $version = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
    $Archive = Join-Path $root "dist\dsh\dsh-unreal-bridge-$version.tgz"
}
$installDsh = Join-Path $PSScriptRoot 'install-dsh-release.ps1'
if (-not $Project) {
    & $installDsh -Archive $Archive -Profile $Profile -DshCli $DshCli
    return
}

. (Join-Path $PSScriptRoot 'ue-project.ps1')
$plan = Get-BridgeProject $Project
if ($plan.Engine -match '^\d+\.\d+' -and $plan.Engine -notmatch '^5\.8(\.|$)') { throw 'This plugin requires UE 5.8.' }
$legacyFile = Join-Path $plan.Legacy 'AgentProjectGraph.uplugin'
Assert-BridgePath $legacyFile
$hasLegacy = Test-Path -LiteralPath $legacyFile -PathType Leaf
$stage = Join-Path $plan.Work ('.stage-' + [guid]::NewGuid().ToString('N'))
$plugin = Join-Path $stage 'DSHUnrealBridge'

function Copy-BridgeCache([string]$From, [string]$To) {
    if (-not (Test-Path -LiteralPath $From -PathType Container)) { return }
    Assert-BridgePath $From
    if (Get-ChildItem -LiteralPath $From -Recurse -Force -Attributes ReparsePoint | Select-Object -First 1) {
        throw "Refusing to copy linked cache contents: $From"
    }
    [IO.Directory]::CreateDirectory((Split-Path -Parent $To)) | Out-Null
    Copy-Item -LiteralPath $From -Destination $To -Recurse -Force
}

$lock = Enter-BridgeProjectLock $plan
try {
    & (Join-Path $PSScriptRoot 'stage-ue-plugin.ps1') -Source (Join-Path $root 'unreal\DSHUnrealBridge') -Plugin $plugin
    $config = 'Config\Knowledge\ProjectMemory.project.json'
    $existingConfig = Join-Path $plan.Target $config
    Assert-BridgePath $existingConfig
    if (Test-Path -LiteralPath $existingConfig -PathType Leaf) {
        Copy-Item -LiteralPath $existingConfig -Destination (Join-Path $plugin $config) -Force
    }
    Copy-BridgeCache (Join-Path $plan.Target 'Cache') (Join-Path $plugin 'Cache')
    if (-not (Test-Path -LiteralPath (Join-Path $plugin 'Cache\identity.json'))) {
        foreach ($name in @('UE','Evidence','Experiences')) {
            $to = Join-Path $plugin "Cache\$name"
            if (-not (Test-Path -LiteralPath $to)) { Copy-BridgeCache (Join-Path $plan.Legacy "Cache\$name") $to }
        }
    }

    & $installDsh -Archive $Archive -Profile $Profile -DshCli $DshCli
    Assert-BridgeEditorClosed $plan.File
    [IO.Directory]::CreateDirectory((Split-Path -Parent $plan.Target)) | Out-Null
    $old = Join-Path $plan.Backup 'DSHUnrealBridge'
    $legacy = Join-Path $plan.Backup 'AgentProjectGraph'
    if ($hasLegacy -or (Test-Path -LiteralPath $plan.Target)) {
        [IO.Directory]::CreateDirectory($plan.Backup) | Out-Null
        Write-Output "UE backup: $($plan.Backup)"
    }
    try {
        if (Test-Path -LiteralPath $plan.Target) { Move-BridgePluginDirectory $plan.Target $old }
        if ($hasLegacy) { Move-BridgePluginDirectory $plan.Legacy $legacy }
        Move-BridgePluginDirectory $plugin $plan.Target
    } catch {
        if (Test-Path -LiteralPath $old) { Move-BridgePluginDirectory $old $plan.Target }
        if (Test-Path -LiteralPath $legacy) { Move-BridgePluginDirectory $legacy $plan.Legacy }
        throw
    }
    if ($hasLegacy) { Write-Output 'Archived AgentProjectGraph. Rebuild graph and memory from the editor menu.' }
    Write-Output "Installed UE plugin: $($plan.Target). Compile it with UE 5.8 before opening this project."
} finally {
    $lock.Dispose()
    $fullStage = [IO.Path]::GetFullPath($stage)
    if ([IO.Path]::GetDirectoryName($fullStage) -eq $plan.Work -and [IO.Path]::GetFileName($fullStage) -match '^\.stage-[0-9a-f]{32}$' -and (Test-Path -LiteralPath $fullStage)) {
        Remove-Item -LiteralPath $fullStage -Recurse -Force
    }
}
