[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Source,
    [Parameter(Mandatory=$true)][string]$Plugin,
    [switch]$IncludeBinaries
)
$ErrorActionPreference = 'Stop'
if (Test-Path -LiteralPath $Plugin) { throw "Staging requires a new directory: $Plugin" }
New-Item -ItemType Directory -Path $plugin -Force | Out-Null
# A runtime allowlist keeps build dependencies, test data and project caches out.
$roots = @('DSHUnrealBridge.uplugin','Source','Config','Skills','ThirdParty','Runtime/Win64/node.exe',
    'Tools/package.json','Tools/knowledge-worker.mjs','Tools/knowledge-core.mjs','Tools/knowledge-tools.mjs','Tools/experience-store.mjs',
    'Tools/ProjectGraph/package.json','Tools/ProjectGraph/dist','Tools/ProjectMemorySystem/package.json','Tools/ProjectMemorySystem/dist')
if ($IncludeBinaries) { $roots += 'Binaries' }
function Copy-ReleaseItem([string]$Relative) {
    $item = Get-Item -LiteralPath (Join-Path $source $Relative)
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked release input: $Relative" }
    if ($item.Name -in @('node_modules','Cache','Intermediate','Saved','DerivedDataCache','.git','.vs','test','tests') -or $item.Extension -in @('.pdb','.map','.log')) { return }
    $target = Join-Path $plugin $Relative
    if ($item.PSIsContainer) {
        New-Item -ItemType Directory -Path $target -Force | Out-Null
        foreach ($child in Get-ChildItem -LiteralPath $item.FullName -Force) { Copy-ReleaseItem (Join-Path $Relative $child.Name) }
    } else {
        New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
        Copy-Item -LiteralPath $item.FullName -Destination $target
    }
}
foreach ($relative in $roots) { Copy-ReleaseItem $relative }
foreach ($name in @('LICENSE','THIRD_PARTY_NOTICES.md')) { Copy-Item -LiteralPath (Join-Path $PSScriptRoot "../$name") -Destination $plugin }
if (-not (Test-Path -LiteralPath (Join-Path $plugin 'Source/DSHUnrealBridge/DSHUnrealBridge.Build.cs'))) { throw 'Source distribution requires UE module sources.' }
& (Join-Path $PSScriptRoot 'check-knowledge.ps1') -PluginRoot $plugin
