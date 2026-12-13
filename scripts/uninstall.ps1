[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Project,
    [ValidatePattern('^[A-Za-z0-9_-]+$')][string]$Profile = 'desktop',
    [string]$DshCli = $env:DSH_CLI
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'ue-project.ps1')
$plan = Get-BridgeProject $Project
$DshCli = & (Join-Path $PSScriptRoot 'resolve-dsh-cli.ps1') -DshCli $DshCli
$lock = Enter-BridgeProjectLock $plan
try {
    & $DshCli plugin --profile $Profile remove dsh-unreal-bridge
    if ($LASTEXITCODE -ne 0) { throw 'DSH package removal failed. The UE plugin was left in place.' }
    if (Test-Path -LiteralPath $plan.Target) {
        Assert-BridgeEditorClosed $plan.File
        [IO.Directory]::CreateDirectory($plan.Backup) | Out-Null
        $archive = Join-Path $plan.Backup 'DSHUnrealBridge'
        Move-BridgePluginDirectory $plan.Target $archive
        Write-Output "UE plugin archived: $archive"
    }
    Write-Output 'Uninstalled. Restart DSH. Project assets have not been changed.'
} finally {
    $lock.Dispose()
}
