[CmdletBinding()]
param(
    [string]$PackagedPlugin,
    [ValidatePattern('^[A-Za-z0-9_.-]+$')][string]$EngineLabel,
    [switch]$IncludeBinaries
)
$ErrorActionPreference = 'Stop'
if (-not $PackagedPlugin) { $PackagedPlugin = Join-Path $PSScriptRoot '../unreal/DSHUnrealBridge' }
$source = (Resolve-Path -LiteralPath $PackagedPlugin).Path
$output = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../dist/ue'))
$required = @(
    'DSHUnrealBridge.uplugin',
    'Runtime/Win64/node.exe', 'Tools/knowledge-worker.mjs',
    'Tools/knowledge-core.mjs', 'Tools/package.json',
    'Tools/ProjectMemorySystem/dist/src/sources/pdfParser.js',
    'Config/Knowledge/ProjectMemory.project.json', 'ThirdParty/Node/LICENSE'
)
if ($IncludeBinaries) {
    if (-not $EngineLabel) { throw 'A compiled release requires -EngineLabel matching its engine build.' }
    $required += @('Binaries/Win64/UnrealEditor.modules', 'Binaries/Win64/UnrealEditor-DSHUnrealBridge.dll', 'Binaries/Win64/UnrealEditor-DSHUnrealBridgeKnowledge.dll', 'Binaries/Win64/UnrealEditor-DSHUnrealBridgeMCP.dll')
}
foreach ($name in $required) {
    if (-not (Test-Path -LiteralPath (Join-Path $source $name) -PathType Leaf)) { throw "Missing packaged file: $name" }
}
New-Item -ItemType Directory -Path $output -Force | Out-Null
$stage = Join-Path $output ('.stage-' + [guid]::NewGuid().ToString('N'))
$plugin = Join-Path $stage 'DSHUnrealBridge'
$version = (Get-Content -LiteralPath (Join-Path $source 'DSHUnrealBridge.uplugin') -Raw | ConvertFrom-Json).VersionName
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid UE plugin version.' }
$fileName = if ($IncludeBinaries) { "DSHUnrealBridge-$version-$EngineLabel.zip" } else { "DSHUnrealBridge-$version-Win64-source.zip" }
$archive = Join-Path $output $fileName
try {
    & (Join-Path $PSScriptRoot 'stage-ue-plugin.ps1') -Source $source -Plugin $plugin -IncludeBinaries:$IncludeBinaries
    # Stable timestamps make the same source release produce the same digest.
    $payload = @(Get-ChildItem -LiteralPath $plugin -Recurse -File)
    foreach ($file in $payload) { $file.LastWriteTimeUtc = [datetime]'2020-01-01T00:00:00Z' }
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $temporaryArchive = Join-Path $stage 'release.zip'
    # .NET Framework's CreateFromDirectory writes Windows backslashes. ZIP paths
    # must use '/' so strict extractors on every platform agree on the boundary.
    $zip = [IO.Compression.ZipFile]::Open($temporaryArchive, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($file in ($payload | Sort-Object FullName)) {
            $entryName = 'DSHUnrealBridge/' + $file.FullName.Substring($plugin.Length + 1).Replace('\','/')
            $entry = $zip.CreateEntry($entryName, [IO.Compression.CompressionLevel]::Optimal)
            $entry.LastWriteTime = [datetimeoffset]'2020-01-01T00:00:00Z'
            $inputStream = [IO.File]::OpenRead($file.FullName)
            $entryStream = $entry.Open()
            try { $inputStream.CopyTo($entryStream) }
            finally { $entryStream.Dispose(); $inputStream.Dispose() }
        }
    } finally { $zip.Dispose() }
    Move-Item -LiteralPath $temporaryArchive -Destination $archive -Force
    $archiveStream = [IO.File]::OpenRead($archive)
    $archiveHasher = [Security.Cryptography.SHA256]::Create()
    try { $digest = [BitConverter]::ToString($archiveHasher.ComputeHash($archiveStream)).Replace('-','').ToLowerInvariant() }
    finally { $archiveStream.Dispose(); $archiveHasher.Dispose() }
    [IO.File]::WriteAllText("$archive.sha256", "$digest  $([IO.Path]::GetFileName($archive))`n")
    if (-not $IncludeBinaries) {
        $repositoryUrl = (Get-Content -LiteralPath (Join-Path $PSScriptRoot '../package.json') -Raw | ConvertFrom-Json).repository.url
        if ($repositoryUrl -notmatch '^(?:git\+)?https://github\.com/([\w.-]+/[\w.-]+?)(?:\.git)?$') { throw 'Expected a GitHub repository URL in package.json.' }
        $repository = $Matches[1]
        $manifest = [ordered]@{
            schemaVersion = 1; pluginName = 'DSHUnrealBridge'; version = $version; platform = 'win32'; arch = 'x64'; kind = 'source';
            visibility = 'public';
            testedEngine = '5.8'; fileName = $fileName; size = (Get-Item -LiteralPath $archive).Length;
            unpackedSize = ($payload | Measure-Object Length -Sum).Sum; fileCount = $payload.Count; sha256 = $digest;
            url = "https://github.com/$repository/releases/download/ue-v$version/$fileName"
        }
        $json = ($manifest | ConvertTo-Json) + "`n"
        [IO.File]::WriteAllText((Join-Path $output 'ue-release.json'), $json)
    }
    Write-Output "UE release: $archive"
    Write-Output "SHA256: $digest"
} finally {
    # Only remove the unique staging directory directly inside this output root.
    $resolvedStage = [IO.Path]::GetFullPath($stage)
    if ([IO.Path]::GetDirectoryName($resolvedStage) -ne $output -or [IO.Path]::GetFileName($resolvedStage) -notlike '.stage-*') { throw 'Unsafe staging directory' }
    if (Test-Path -LiteralPath $resolvedStage) { Remove-Item -LiteralPath $resolvedStage -Recurse -Force }
}
