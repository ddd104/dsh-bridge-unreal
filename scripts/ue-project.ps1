# Shared preflight for the source installer and uninstaller.
function Assert-BridgePath([string]$Path) {
    $current = [IO.Path]::GetFullPath($Path)
    while ($current) {
        if ((Test-Path -LiteralPath $current) -and
            ((Get-Item -LiteralPath $current -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Refusing to use a linked project path: $current"
        }
        $current = [IO.Path]::GetDirectoryName($current)
    }
}

function Assert-BridgeEditorClosed([string]$ProjectFile) {
    $editors = Get-CimInstance Win32_Process -Filter "Name = 'UnrealEditor.exe' OR Name = 'UnrealEditor-Cmd.exe'"
    foreach ($editor in $editors) {
        $command = ([string]$editor.CommandLine).Replace('/', '\')
        $projects = @([regex]::Matches($command, '(?:"[^"]*"|[^\s"])+') | ForEach-Object {
            $_.Value.Replace('"','') -replace '^-project=', ''
        } | Where-Object { $_ -match '\.uproject$' })
        if (-not $projects.Count) { throw 'Cannot identify a running UE project. Close that editor before changing plugins.' }
        foreach ($openProject in $projects) {
            if ([IO.Path]::IsPathRooted($openProject)) {
                if ([IO.Path]::GetFullPath($openProject) -ne $ProjectFile) { continue }
            } elseif ([IO.Path]::GetFileName($openProject) -ne [IO.Path]::GetFileName($ProjectFile)) { continue }
            throw 'Close the target Unreal Editor before changing plugins. No process has been stopped.'
        }
    }
}

function Get-BridgeProject([string]$Project) {
    $file = (Resolve-Path -LiteralPath $Project).Path
    if ([IO.Path]::GetExtension($file) -ne '.uproject' -or -not (Test-Path -LiteralPath $file -PathType Leaf)) {
        throw 'Project must be an existing .uproject file.'
    }
    Assert-BridgePath $file
    $descriptor = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($null -eq $descriptor.FileVersion) { throw 'Invalid Unreal project descriptor.' }
    $root = Split-Path -Parent $file
    $target = Join-Path $root 'Plugins\DSHUnrealBridge'
    $backups = Join-Path $root 'Saved\DSHUnrealBridgeBackups'
    $work = Join-Path $root 'Saved\DSHUnrealBridgeInstaller'
    foreach ($path in @($target, $backups, $work)) { Assert-BridgePath $path }
    if (Test-Path -LiteralPath $target) {
        $pluginFile = Join-Path $target 'DSHUnrealBridge.uplugin'
        Assert-BridgePath $pluginFile
        if (-not (Test-Path -LiteralPath $pluginFile -PathType Leaf)) { throw "Unrelated plugin folder: $target" }
    }
    Assert-BridgeEditorClosed $file
    [pscustomobject]@{
        File = $file
        Engine = $descriptor.EngineAssociation
        Target = $target
        Legacy = Join-Path $root 'Plugins\AgentProjectGraph'
        Work = $work
        Backup = Join-Path $backups ((Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '-' + [guid]::NewGuid().ToString('N'))
    }
}

function Enter-BridgeProjectLock($Plan) {
    [IO.Directory]::CreateDirectory($Plan.Work) | Out-Null
    # Use the same exclusive lock as the settings-page installer.
    $path = Join-Path $Plan.Work 'install.lock'
    [IO.FileStream]::new($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
}

function Move-BridgePluginDirectory([string]$Source, [string]$Destination) {
    # Windows may briefly retain a handle on the staged node.exe after the worker check.
    for ($attempt = 0; ; $attempt++) {
        try {
            [IO.Directory]::Move($Source, $Destination)
            return
        } catch {
            $code = $_.Exception.GetBaseException().HResult -band 0xffff
            if ($attempt -ge 5 -or $code -notin @(5, 32, 33) -or (Test-Path -LiteralPath $Destination)) { throw }
            Start-Sleep -Milliseconds (100 * ($attempt + 1))
        }
    }
}
