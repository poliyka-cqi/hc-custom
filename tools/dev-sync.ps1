#Requires -Version 7
<#
.SYNOPSIS
  Mirrors this repo's mods into herdr-app while you edit them.

.DESCRIPTION
  herdr-app hot-reloads only files that really live in its own folder: it
  never sees edits behind a junction or symlink. So edit the mods in this repo
  and keep this running: each save is copied to <herdr home>/mods/<mod> and
  Herdr reloads it.

  It syncs one way, repo -> Herdr. On start it stops if Herdr's copy holds
  changes the repo doesn't have (edited there directly), so nothing is lost;
  move them into the repo first, or pass -Force to take the repo's version.

.EXAMPLE
  pwsh tools/dev-sync.ps1           # sync, then keep watching (Ctrl+C stops)
  pwsh tools/dev-sync.ps1 -Once     # sync once and exit
#>
[CmdletBinding()]
param(
    [switch]$Once,
    [switch]$Force
)

$ErrorActionPreference = "Stop"
$repoMods = Join-Path (Split-Path -Parent $PSScriptRoot) "mods"
$appHome = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path ([Environment]::GetFolderPath("UserProfile")) ".config/herdr-app" }
$appMods = Join-Path $appHome "mods"
if (-not (Test-Path -LiteralPath $appMods)) { throw "Herdr mods folder was not found: $appMods" }
if ((Get-Item -LiteralPath $appMods).LinkType) { throw "$appMods is a link; Herdr won't hot-reload through it. Make it a real folder first." }

# Herdr rewrites these in every mod folder; they are not ours to sync.
function Test-Generated([string]$rel) { $rel -like "*.d.ts" -or (Split-Path -Leaf $rel) -eq "jsconfig.json" }

function Get-Files([string]$root, [string[]]$mods) {
    $files = @{}
    foreach ($m in $mods) {
        $dir = Join-Path $root $m
        if (-not (Test-Path -LiteralPath $dir)) { continue }
        foreach ($f in Get-ChildItem -LiteralPath $dir -File -Recurse -Force) {
            $rel = $f.FullName.Substring($root.Length).TrimStart([char]92, [char]47)
            if (-not (Test-Generated $rel)) { $files[$rel] = $f }
        }
    }
    return $files
}

function Test-SameContent($a, $b) {
    if ($a.Length -ne $b.Length) { return $false }
    if ($a.LastWriteTimeUtc -eq $b.LastWriteTimeUtc) { return $true }
    return (Get-FileHash -LiteralPath $a.FullName).Hash -eq (Get-FileHash -LiteralPath $b.FullName).Hash
}

# Same bytes once CR is dropped: a CRLF／LF difference is not an edit.
function Test-SameText($a, $b) {
    $x = [IO.File]::ReadAllText($a.FullName).Replace("`r", "")
    $y = [IO.File]::ReadAllText($b.FullName).Replace("`r", "")
    return [string]::Equals($x, $y, [StringComparison]::Ordinal)
}

function Sync-Mods([switch]$CheckDrift) {
    $mods = @(Get-ChildItem -LiteralPath $repoMods -Directory | ForEach-Object Name)
    $src = Get-Files $repoMods $mods
    $dst = Get-Files $appMods $mods
    $copy = @($src.Keys | Where-Object { -not $dst.ContainsKey($_) -or -not (Test-SameContent $src[$_] $dst[$_]) } | Sort-Object)
    $delete = @($dst.Keys | Where-Object { -not $src.ContainsKey($_) } | Sort-Object)

    if ($CheckDrift -and -not $Force) {
        # Herdr-only files, or Herdr's copy edited after the repo's.
        $drift = @($delete) + @($copy | Where-Object {
            $dst.ContainsKey($_) -and $dst[$_].LastWriteTimeUtc -gt $src[$_].LastWriteTimeUtc -and -not (Test-SameText $src[$_] $dst[$_])
        })
        if ($drift.Count) {
            Write-Host "Herdr 那份有 repo 沒有的修改，沒有同步任何檔案：" -ForegroundColor Yellow
            $drift | Sort-Object -Unique | ForEach-Object { Write-Host "  $_" }
            Write-Host "把這些改動搬進 repo 後再執行；或加 -Force 以 repo 為準覆蓋。" -ForegroundColor Yellow
            exit 1
        }
    }

    foreach ($rel in $copy) {
        $target = Join-Path $appMods $rel
        New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
        Copy-Item -LiteralPath $src[$rel].FullName -Destination $target -Force
        Write-Host ("[{0:HH:mm:ss}] ↻ {1}" -f (Get-Date), ($rel -replace "\\", "/"))
    }
    foreach ($rel in $delete) {
        Remove-Item -LiteralPath $dst[$rel].FullName -Force
        Write-Host ("[{0:HH:mm:ss}] ✕ {1}" -f (Get-Date), ($rel -replace "\\", "/")) -ForegroundColor DarkGray
    }
    return $copy.Count + $delete.Count
}

$n = Sync-Mods -CheckDrift
Write-Host ("已同步 {0} → {1}（{2} 個檔案有變更）" -f $repoMods, $appMods, $n) -ForegroundColor Green
if ($Once) { return }

$watcher = [IO.FileSystemWatcher]::new($repoMods)
$watcher.IncludeSubdirectories = $true
$watcher.NotifyFilter = [IO.NotifyFilters]"FileName, DirectoryName, LastWrite, Size"
$events = foreach ($name in "Changed", "Created", "Deleted", "Renamed") {
    Register-ObjectEvent -InputObject $watcher -EventName $name -SourceIdentifier "hc-custom-sync-$name"
}
$watcher.EnableRaisingEvents = $true
Write-Host "監看中，存檔就會同步到 Herdr。Ctrl+C 結束。" -ForegroundColor Cyan
try {
    while ($true) {
        if (-not (Wait-Event -Timeout 1)) { continue }
        # Let an editor finish its write／rename burst, then diff everything once.
        Start-Sleep -Milliseconds 200
        Get-Event | Remove-Event
        [void](Sync-Mods)
    }
} finally {
    $watcher.EnableRaisingEvents = $false
    Get-EventSubscriber | Where-Object SourceIdentifier -like "hc-custom-sync-*" | Unregister-Event
    $watcher.Dispose()
}
