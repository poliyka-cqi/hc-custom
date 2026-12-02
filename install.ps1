#Requires -Version 7
<#
.SYNOPSIS
  Installs hc-custom components into herdr-app.

.DESCRIPTION
  With no arguments in a terminal, opens a checklist to pick components.
  Required components are added automatically, and only the key bindings of
  the chosen components are merged into keys.json.

.EXAMPLE
  .\install.ps1                                   # interactive checklist
  .\install.ps1 -List                             # show components
  .\install.ps1 -Mods manager-view,tab-sort       # just these (and what they need)
  .\install.ps1 -All -Exclude fonts               # everything except fonts
  .\install.ps1 -Mods tab-sort -DryRun            # show the plan, change nothing
#>
[CmdletBinding()]
param(
    [string[]]$Mods,
    [string[]]$Exclude,
    [switch]$All,
    [switch]$List,
    [switch]$DryRun,
    [switch]$OverwriteKeys,
    [switch]$SkipFonts,
    [switch]$SkipIcons,
    [switch]$SkipLayout
)

$ErrorActionPreference = "Stop"
$packageRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$userRoot = [Environment]::GetFolderPath("UserProfile")
$appHome = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $userRoot ".config/herdr-app" }
$backupRoot = Join-Path $appHome "backups/hc-custom"
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"

$manifest = Get-Content -LiteralPath (Join-Path $packageRoot "manifest.json") -Raw | ConvertFrom-Json -AsHashtable
$components = $manifest.components
$byId = @{}
foreach ($c in $components) { $byId[$c.id] = $c }

# ---------------------------------------------------------------- helpers

function Test-Installed($c) {
    switch ($c.kind) {
        "mod"    { return Test-Path -LiteralPath (Join-Path $appHome "mods/$($c.id)/main.js") }
        "layout" { return Test-Path -LiteralPath (Join-Path $appHome "layouts/$($c.id).json") }
        "fonts"  { return [bool](Get-ChildItem -LiteralPath (Join-Path $appHome "fonts") -Filter "FiraCode*" -ErrorAction SilentlyContinue) }
        "keys"   { return $false }
    }
}

function Assert-Known([string[]]$ids) {
    $unknown = @($ids | Where-Object { -not $byId.ContainsKey($_) })
    if ($unknown.Count) {
        throw "Unknown component(s): $($unknown -join ', '). Run .\install.ps1 -List to see them."
    }
}

# Everything $ids needs, transitively.
function Resolve-Selection([string[]]$ids) {
    $set = [System.Collections.Generic.List[string]]::new()
    $queue = [System.Collections.Generic.Queue[string]]::new()
    foreach ($id in $ids) { $queue.Enqueue($id) }
    while ($queue.Count) {
        $id = $queue.Dequeue()
        if ($set.Contains($id)) { continue }
        $set.Add($id)
        foreach ($r in @($byId[$id].requires)) { if ($r) { $queue.Enqueue($r) } }
    }
    # Keep manifest order.
    return @($components | Where-Object { $set.Contains($_.id) } | ForEach-Object { $_.id })
}

# Components that need $id, transitively (unchecking $id unchecks them).
function Get-Dependents([string]$id) {
    $out = [System.Collections.Generic.HashSet[string]]::new()
    $queue = [System.Collections.Generic.Queue[string]]::new()
    $queue.Enqueue($id)
    while ($queue.Count) {
        $cur = $queue.Dequeue()
        foreach ($c in $components) {
            if (@($c.requires) -contains $cur -and $out.Add($c.id)) { $queue.Enqueue($c.id) }
        }
    }
    # Mutual requirements (manager-view <-> agent-hover-card) loop back to $id.
    return @($out | Where-Object { $_ -ne $id })
}

function Show-List {
    Write-Host ""
    Write-Host "hc-custom $($manifest.version) components  (Herdr home: $appHome)" -ForegroundColor Cyan
    Write-Host ""
    foreach ($c in $components) {
        $mark = if (Test-Installed $c) { "installed" } else { "" }
        Write-Host ("  {0,-20} {1,-7} {2,-10} {3}" -f $c.id, $c.kind, $mark, $c.title)
        Write-Host ("  {0,-20} {1}" -f "", $c.description) -ForegroundColor DarkGray
        if ($c.requires) { Write-Host ("  {0,-20} requires: {1}" -f "", ($c.requires -join ", ")) -ForegroundColor DarkGray }
    }
    Write-Host ""
}

# Arrow-key checklist. Returns the chosen ids, or $null when cancelled.
function Select-Interactive([string[]]$initial) {
    $chosen = [System.Collections.Generic.HashSet[string]]::new([string[]]$initial)
    $cursor = 0
    $width = [Math]::Max(40, [Console]::WindowWidth - 1)
    Write-Host ""
    Write-Host "選擇要安裝的元件" -ForegroundColor Cyan
    Write-Host "  ↑↓ 或 j/k 移動 · Space 勾選 · a 全選 · n 全不選 · Enter 安裝 · q 取消" -ForegroundColor DarkGray
    Write-Host ""
    $lines = $components.Count + 2
    for ($i = 0; $i -lt $lines; $i++) { Write-Host "" }
    $top = [Console]::CursorTop - $lines
    $note = ""
    [Console]::CursorVisible = $false
    try {
        while ($true) {
            [Console]::SetCursorPosition(0, $top)
            for ($i = 0; $i -lt $components.Count; $i++) {
                $c = $components[$i]
                $box = if ($chosen.Contains($c.id)) { "[x]" } else { "[ ]" }
                $pointer = if ($i -eq $cursor) { ">" } else { " " }
                $tag = if (Test-Installed $c) { " (已安裝)" } else { "" }
                $text = "$pointer $box $($c.title)$tag — $($c.description)"
                if ($text.Length -gt $width) { $text = $text.Substring(0, $width - 1) + "…" }
                $color = if ($i -eq $cursor) { "Yellow" } elseif ($chosen.Contains($c.id)) { "White" } else { "DarkGray" }
                Write-Host $text.PadRight($width) -ForegroundColor $color
            }
            Write-Host "".PadRight($width)
            Write-Host $note.PadRight($width) -ForegroundColor DarkCyan
            $note = ""

            $key = [Console]::ReadKey($true)
            $c = $components[$cursor]
            switch ($key.Key) {
                "UpArrow"   { $cursor = ($cursor - 1 + $components.Count) % $components.Count; continue }
                "DownArrow" { $cursor = ($cursor + 1) % $components.Count; continue }
                "Enter"     { return @($components | Where-Object { $chosen.Contains($_.id) } | ForEach-Object { $_.id }) }
                "Escape"    { return $null }
            }
            switch ($key.KeyChar) {
                "k" { $cursor = ($cursor - 1 + $components.Count) % $components.Count }
                "j" { $cursor = ($cursor + 1) % $components.Count }
                "q" { return $null }
                "a" { foreach ($x in $components) { [void]$chosen.Add($x.id) } }
                "n" { $chosen.Clear() }
                " " {
                    if ($chosen.Contains($c.id)) {
                        $gone = @(Get-Dependents $c.id | Where-Object { $chosen.Contains($_) })
                        [void]$chosen.Remove($c.id)
                        foreach ($d in $gone) { [void]$chosen.Remove($d) }
                        if ($gone.Count) { $note = "也取消了需要它的：$($gone -join ', ')" }
                    } else {
                        $added = @(Resolve-Selection @($c.id) | Where-Object { $_ -ne $c.id -and -not $chosen.Contains($_) })
                        foreach ($d in (Resolve-Selection @($c.id))) { [void]$chosen.Add($d) }
                        if ($added.Count) { $note = "一併勾選它需要的：$($added -join ', ')" }
                    }
                }
            }
        }
    } finally {
        [Console]::CursorVisible = $true
    }
}

function Backup-File([string]$path) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return }
    $relative = $path.Substring($appHome.Length).TrimStart([char]92, [char]47)
    $destination = Join-Path (Join-Path $backupRoot $stamp) $relative
    New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
    Copy-Item -LiteralPath $path -Destination $destination -Force
}

# The path with every junction／symlink on the way resolved.
function Resolve-RealPath([string]$path) {
    $full = [IO.Path]::GetFullPath($path)
    $parent = Split-Path -Parent $full
    $real = if ($parent) { Join-Path (Resolve-RealPath $parent) (Split-Path -Leaf $full) } else { $full }
    $item = Get-Item -LiteralPath $real -Force -ErrorAction SilentlyContinue
    if ($item -and $item.LinkTarget) {
        return Resolve-RealPath ([IO.Path]::Combine((Split-Path -Parent $real), $item.LinkTarget))
    }
    return $real.TrimEnd([char]92, [char]47)
}

function Copy-Tree([string]$source, [string]$destination) {
    if (-not (Test-Path -LiteralPath $source)) { throw "Package path was not found: $source" }
    Get-ChildItem -LiteralPath $source -File -Recurse | ForEach-Object {
        $relative = $_.FullName.Substring($source.Length).TrimStart([char]92, [char]47)
        if ($SkipIcons -and $relative.StartsWith("material-icons", [StringComparison]::OrdinalIgnoreCase)) { return }
        if ($relative -like "*.d.ts" -or $relative -eq "jsconfig.json") { return }
        $target = Join-Path $destination $relative
        New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
        Copy-Item -LiteralPath $_.FullName -Destination $target -Force
    }
}

function Read-JsonFile([string]$path) {
    if (Test-Path -LiteralPath $path) {
        $raw = Get-Content -LiteralPath $path -Raw
        if ($raw.Trim()) { return $raw | ConvertFrom-Json -AsHashtable }
    }
    return [ordered]@{}
}

function Write-JsonFile([string]$path, $value) {
    Backup-File $path
    $value | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $path -Encoding utf8NoBOM
}

# ---------------------------------------------------------------- selection

if ($List) { Show-List; return }

if ($Mods) { $Mods = @($Mods | ForEach-Object { $_ -split "," } | Where-Object { $_ }) }
if ($Exclude) { $Exclude = @($Exclude | ForEach-Object { $_ -split "," } | Where-Object { $_ }) }
$Exclude = @($Exclude) + @(if ($SkipFonts) { "fonts" }) + @(if ($SkipLayout) { "manager-workspace" }) | Where-Object { $_ }
if ($Mods) { Assert-Known $Mods }
if ($Exclude) { Assert-Known $Exclude }

$interactive = -not $Mods -and -not $All -and -not [Console]::IsInputRedirected -and $Host.Name -eq "ConsoleHost"
if ($Mods) {
    $requested = $Mods
} elseif ($All -or -not $interactive) {
    $requested = @($components | ForEach-Object { $_.id })
} else {
    $initial = @($components | Where-Object { $Exclude -notcontains $_.id } | ForEach-Object { $_.id })
    $requested = Select-Interactive (Resolve-Selection $initial)
    if ($null -eq $requested) { Write-Host "已取消，沒有變更任何檔案。"; return }
}

$requested = @($requested | Where-Object { $Exclude -notcontains $_ })
$selected = Resolve-Selection $requested
$blocked = @($selected | Where-Object { $Exclude -contains $_ })
if ($blocked.Count) {
    throw "Excluded component(s) are required by the selection: $($blocked -join ', ')"
}
if (-not $selected.Count) { Write-Host "沒有選擇任何元件。"; return }

$auto = @($selected | Where-Object { $requested -notcontains $_ })
$chosen = @($selected | ForEach-Object { $byId[$_] })

Write-Host ""
Write-Host "將安裝：" -ForegroundColor Cyan
foreach ($c in $chosen) {
    $why = if ($auto -contains $c.id) { "  (依賴自動加入)" } else { "" }
    Write-Host ("  - {0,-20} {1}{2}" -f $c.id, $c.title, $why)
}

# Key bindings of the chosen components, and which would replace the person's own.
$keysPath = Join-Path $appHome "keys.json"
$keys = Read-JsonFile $keysPath
$conflicts = @()
$bindings = @()
foreach ($c in $chosen) {
    if (-not $c.keys) { continue }
    foreach ($section in $c.keys.Keys) {
        foreach ($key in $c.keys[$section].Keys) {
            $action = $c.keys[$section][$key]
            $current = if ($keys.Contains($section)) { $keys[$section][$key] } else { $null }
            $b = [pscustomobject]@{ Section = $section; Key = $key; Action = $action; Current = $current }
            $bindings += $b
            if ($null -ne $current -and ($current | ConvertTo-Json -Compress) -ne ($action | ConvertTo-Json -Compress)) { $conflicts += $b }
        }
    }
}
$replace = [bool]$OverwriteKeys
if ($conflicts.Count) {
    Write-Host ""
    Write-Host "這些按鍵你已經綁了別的動作：" -ForegroundColor Yellow
    foreach ($b in $conflicts) {
        Write-Host ("  [{0}] {1}: {2}  →  {3}" -f $b.Section, $b.Key, ($b.Current | ConvertTo-Json -Compress), $b.Action)
    }
    if (-not $OverwriteKeys -and $interactive -and -not $DryRun) {
        $replace = (Read-Host "要覆蓋它們嗎？[y/N]") -match "^(y|yes)$"
    }
    if (-not $replace) { Write-Host "保留你原本的設定，略過這些按鍵（加 -OverwriteKeys 可覆蓋）。" -ForegroundColor DarkGray }
}

if ($DryRun) {
    Write-Host ""
    Write-Host ("DryRun：會合併 {0} 個按鍵（{1} 個衝突{2}），沒有變更任何檔案。" -f $bindings.Count, $conflicts.Count, $(if ($replace) { "，會覆蓋" } else { "，會略過" }))
    return
}

# ---------------------------------------------------------------- install

if (-not (Test-Path -LiteralPath $appHome)) { throw "Herdr app home was not found: $appHome" }
if (-not (Get-Command herdr-app -ErrorAction SilentlyContinue)) { throw "herdr-app was not found on PATH." }

$modDestination = Join-Path $appHome "mods"
foreach ($c in $chosen | Where-Object kind -eq "mod") {
    $source = Join-Path $packageRoot "mods/$($c.id)"
    $target = Join-Path $modDestination $c.id
    # Developer setup: Herdr's mods folder is a junction to this repo.
    if ((Resolve-RealPath $source) -ieq (Resolve-RealPath $target)) {
        Write-Host "  $($c.id)：Herdr 已直接使用這個 repo 的檔案，略過複製" -ForegroundColor DarkGray
        continue
    }
    Copy-Tree $source $target
}

foreach ($c in $chosen | Where-Object kind -eq "layout") {
    $layout = Join-Path $appHome "layouts/$($c.id).json"
    New-Item -ItemType Directory -Path (Split-Path -Parent $layout) -Force | Out-Null
    Backup-File $layout
    Copy-Item -LiteralPath (Join-Path $packageRoot $c.file) -Destination $layout -Force
}

if ($bindings.Count) {
    foreach ($b in $bindings) {
        if ($conflicts -contains $b -and -not $replace) { continue }
        if (-not $keys.Contains($b.Section)) { $keys[$b.Section] = [ordered]@{} }
        $keys[$b.Section][$b.Key] = $b.Action
    }
    Write-JsonFile $keysPath $keys
}

foreach ($c in $chosen | Where-Object kind -eq "fonts") {
    $fonts = Join-Path $appHome "fonts"
    New-Item -ItemType Directory -Path $fonts -Force | Out-Null
    Get-ChildItem -LiteralPath (Join-Path $packageRoot "fonts") -File | Copy-Item -Destination $fonts -Force
    $settingsPath = Join-Path $appHome "settings.json"
    $settings = Read-JsonFile $settingsPath
    $fragment = Get-Content -LiteralPath (Join-Path $packageRoot $c.settings) -Raw | ConvertFrom-Json -AsHashtable
    foreach ($k in $fragment.Keys) { $settings[$k] = $fragment[$k] }
    Write-JsonFile $settingsPath $settings
}

$failed = @()
foreach ($c in $chosen | Where-Object kind -eq "mod") {
    # herdr-app.exe is a GUI-subsystem binary: PowerShell leaves $LASTEXITCODE
    # unset for it, so read the verdict from its output.
    $result = @(& herdr-app check (Join-Path $modDestination $c.id) 2>&1 | ForEach-Object { "$_" })
    if (-not ($result -match "^check passed")) {
        $failed += $c.id
        Write-Host ($result -join [Environment]::NewLine) -ForegroundColor Red
    }
}
if ($failed.Count) { throw ("Herdr mod checks failed: " + ($failed -join ", ")) }

Write-Host ""
Write-Host "已安裝到 $appHome" -ForegroundColor Green
if (Test-Path -LiteralPath (Join-Path $backupRoot $stamp)) { Write-Host "備份：$(Join-Path $backupRoot $stamp)" }
if ($selected -contains "manager-workspace") {
    Write-Host "切換版面：herdr-app do layout.switch --name manager-workspace"
}
