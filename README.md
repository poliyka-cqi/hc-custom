# hc-custom (Herdr Suite)

Windows 版 herdr-app 的客製套件。它把 agent panel、Spaces、Changes、Files 樹、tab 管理、panel 導覽、terminal Vim 選取模式與 FiraCode 字型集中在同一個套件裡。

需求：herdr-app 0.1.18 以上、herdr-core (`hc`)、Python 3（角色資料與對話歷史）、Git for Windows 內附的 Vim（terminal-visual）。

## 安裝

1. 確認 herdr-app 已安裝並且 Herdr 正在執行。
2. 取得套件並執行安裝器：

    ```powershell
    git clone https://github.com/poliyka-cqi/hc-custom.git
    cd hc-custom
    Set-ExecutionPolicy -Scope Process Bypass
    .\install.ps1
    ```

直接執行 `.\install.ps1` 會開啟勾選清單：`↑↓`／`j k` 移動、`Space` 勾選、`a` 全選、`n` 全不選、`Enter` 安裝、`q` 取消。勾選元件時會一併勾選它需要的元件，取消時也會取消需要它的元件。

不想用清單時：

```powershell
.\install.ps1 -List                            # 列出所有元件和安裝狀態
.\install.ps1 -Mods manager-view,tab-sort      # 只裝這些（和它們需要的）
.\install.ps1 -All -Exclude fonts              # 全部，但不要字型
.\install.ps1 -Mods tab-sort -DryRun           # 只顯示會做什麼，不改任何檔案
```

其他參數：`-OverwriteKeys` 覆蓋你已綁成別的動作的按鍵（預設保留你的設定並列出衝突）、`-SkipIcons` 不裝 Files 的 Material 圖示。舊參數 `-SkipFonts`、`-SkipLayout` 仍可使用。需要 PowerShell 7。

安裝器只複製選到的元件，也只合併它們需要的按鍵；寫入前會把 keys.json、settings.json 和版面備份到 `backups/hc-custom/<時間>`。元件清單、依賴和按鍵都定義在 `manifest.json`。

之後要更新，在 repo 裡 `git pull` 再執行一次 `.\install.ps1`。裝了版面的話，用這行切過去：

    herdr-app do layout.switch --name manager-workspace

## 模組

- manager-view 顯示 agent 狀態、角色、模型和 effort，支援搜尋、gg、G、j/k。
- agent-hover-card 是 manager-view 的 hover 卡片：固定寬度、自動換行，依狀態上色，顯示模型、effort、資料夾與位址。
- navigable-spaces、navigable-changes、transfer-files 提供 Vim 導覽和搜尋。
- transfer-files 使用 Cursor 的 Material Icon Theme 5.40.0 圖示對應。
- herdr-name-tabs 顯示 Herdr 名稱並支援重新命名。
- pane-direction 實作 Ctrl+W 後的 pane 導覽與分割。
- tab-sort 用 j/k 選取，Shift+j/k 排序，並可重新命名和複製名稱。
- terminal-visual 用 Vim 進入 terminal 選取模式，支援一般 terminal、Codex、Claude Code 和 agy 的歷史。

## 快捷鍵

- Ctrl+Shift+M 開啟 agent manager。
- Ctrl+Shift+U 開啟 Tab Sort。
- Ctrl+W 再按 h/j/k/l 切換 panel 或 pane。
- Ctrl+Shift+V 在 terminal 開啟 Vim 選取模式。
- terminal 選取模式使用原生 Vim 動作、Ctrl+F、Ctrl+B、yy 和 Esc。

## 套件內容

mods/、config/、fonts/ 和必要的 Material icons 會被安裝。Herdr 自動產生的 .d.ts、jsconfig.json、view.json、shared.json、window state 和 telemetry 不在套件內。

## 開發

在自己的電腦上改這些 mod 時，讓 Herdr 直接讀 repo，存檔就會熱重載，改完直接 commit：

```powershell
# Herdr 關閉時執行（Herdr 開著時搬資料夾會讓它的檔案監看失效，要重開才恢復）
$app = "$HOME\.config\herdr-app\mods"; $repo = "<repo>\mods"
Get-ChildItem $app -Directory | Where-Object { -not (Test-Path (Join-Path $repo $_.Name)) } |
    Move-Item -Destination $repo          # Herdr 內建的 mod 一起搬進來（.gitignore 會忽略）
Remove-Item -Recurse -Force $app           # 剩下的是 repo 已有的 mod 舊副本，先自行備份
New-Item -ItemType Junction -Path $app -Target $repo
```

- 要連結的是**整個** `mods` 資料夾。只把單一 mod 資料夾做成 junction 時，Herdr 讀得到檔案，但收不到變更通知，不會熱重載。
- Herdr 會使用 repo 目前 checkout 的分支；切換分支就等於切換正在用的 mod 版本。
- `.gitignore` 用白名單只追蹤這個套件的 mod；新增 mod 時要把它加進白名單和 `manifest.json`。
- 連結後在這台電腦執行 `install.ps1`，mod 會自動略過複製，只處理版面、按鍵和字型。

## 分享前檢查

請不要把個人的 view.json、shared.json、window.json、terminal session、SSH 設定或 role/session records 一起分享。manager-view 和 terminal-visual 會在使用者自己的機器上讀取這些資料。
