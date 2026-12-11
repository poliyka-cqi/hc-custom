# hc-custom (Herdr Suite)

herdr-app（Windows、macOS）的客製套件。它把 agent panel、Spaces、Changes、Files 樹、tab 管理、panel 導覽、terminal Vim 選取模式與 FiraCode 字型集中在同一個套件裡。

需求：herdr-app 0.1.18 以上、herdr-core (`hc`)、Python 3（角色資料與對話歷史）；Windows 另需 Git for Windows 內附的 Vim（terminal-visual）。

## 安裝

### Windows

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

### macOS

需求：Python 3.9 以上（系統內建的 `/usr/bin/python3` 即可，不需要額外套件；它需要 Xcode Command Line Tools，沒裝時第一次執行會跳出安裝視窗，也可以先用 `xcode-select --install` 安裝）、Herdr 0.1.18，`herdr-app` 在 PATH 上（預設在 `~/.local/bin`）。Herdr 的資料夾預設是 `~/.config/herdr-app`，可用 `HERDR_APP_HOME` 改。

```sh
git clone https://github.com/poliyka-cqi/hc-custom.git
cd hc-custom
python3 install.py
```

行為和 `install.ps1` 相同（勾選清單的按鍵、依賴展開、按鍵衝突處理、備份），參數對照：

```sh
python3 install.py --list                             # 列出所有元件和安裝狀態
python3 install.py --mods manager-view,tab-sort       # 只裝這些（和它們需要的）
python3 install.py --all --exclude fonts              # 全部，但不要字型
python3 install.py --mods tab-sort --dry-run          # 只顯示會做什麼，不改任何檔案
python3 install.py --all --overwrite-keys --skip-icons
```

沒有改變的檔案不會重寫，重跑安裝器不會改動任何東西，也不會建立新的備份。

## 模組

- manager-view 顯示 agent 狀態、角色、模型和 effort，支援搜尋、gg、G、j/k。
- agent-hover-card 是 manager-view 的 hover 卡片：固定寬度、自動換行，依狀態上色，顯示模型、effort、資料夾與位址。
- navigable-spaces、navigable-changes、transfer-files 提供 Vim 導覽和搜尋。
- brand-bar 是側欄頂列：Herdr 標誌旁多了 Spaces 按鈕，點開是和原本一樣的 Spaces 清單（popup，選好就關閉）。manager-workspace 版面把側欄的 Spaces 區塊隱藏，讓 Agents 用滿側欄；在 Agents 按 Ctrl+W 再按 k 也會打開這個清單。
- Spaces 清單每台機器和每個 space 旁有眼睛：關掉後，那台機器或那個 space 的 agent 就不會出現在 Agents（釘選的也一樣，子 agent 跟著隱藏），也不算進 Manager View 的數量和 agent 切換順序。Agents 底部會顯示「已隱藏 N 個 · 全部顯示」。底部狀態列的 agent 數量和 Herdr 的通知不受影響。
- transfer-files 使用 Cursor 的 Material Icon Theme 5.40.0 圖示對應。
- transfer-files 可以新增、改名、複製、剪下、貼上、刪除檔案和資料夾：用右鍵選單、把項目拖到資料夾上搬移，或用下方的 Vim 按鍵。本機和遠端機器都可用（需要 Python 3）；刪除前會確認，刪除後無法復原。
- 在 transfer-files 點檔案（或按 `l`／Enter）會在畫面中央開一個檔案視窗，可以拖著標題列移動。`i` 用內建編輯器修改、Ctrl+S 儲存、Ctrl+Q 或「完成」結束編輯；`v` 改用真正的 Vim 開同一個檔案（在 Herdr 的 peek 浮窗裡，可以直接打字；本機用 Git for Windows 的 Vim，遠端用該機器的 vim），`:wq` 離開後浮窗自動關閉。存檔前會檢查檔案是否在你編輯時被別人改過，原本的 CRLF／LF 會保留。
- toast-card 是通知卡片（manager-workspace 版面已啟用；其他版面在根節點加 `"toast": "toast-card"`）：右下角 380×104 的卡片，從右側滑入，新的在最上面，有陰影和上亮下暗的立體感。顏色和 Agents 側欄一致（需要你＝Pending 琥珀金、進行中＝Working 藍、完成＝Done 綠、閒置＝Idle 紫、錯誤＝紅；注意＝青、通知＝灰）。agent 的通知會顯示它最新的一段回覆（Claude Code、Codex，最多三行，超過用 …）。卡片外框就是倒數：狀態色的邊框從右上角開始順時針消失，5 秒後關閉；滑鼠停在卡片上就不關閉、邊框回滿，其他卡片關閉時它也不會移動，移開後重新倒數 5 秒。「需要你」的卡片不會自己消失（邊框改成呼吸閃爍），用左上角的 ✕ 關閉。點卡片會跳到那個 agent。
- voice-alert 是「需要你」的人聲提示：agent 在等你時，用人聲（Edge 神經語音「曉臻」，前面一聲輕叮）說「需要你處理一下」，取代 Herdr 原本的音效。可選：裝好後預設不開，在指令面板（Ctrl+Shift+P）搜「人聲提示」打開開關，同一個視窗可以試聽或關掉（關掉就回到 Herdr 原本的音效）。開關寫的是 `settings.json` 的 `sounds.blocked`。
- herdr-name-tabs 顯示 Herdr 名稱並支援重新命名。
- pane-direction 實作 Ctrl+W 後的 pane 導覽與分割。
- tab-sort 用 j/k 選取，Shift+j/k 排序，並可重新命名和複製名稱。
- inspector 是檢查模式：Ctrl+Shift+I 後點一下選區塊、拖曳框選，可以連續選多個（標上 1、2、3…），再用編號寫要做的事（例如「1 放到 2 上面」），按 Enter 或「完成並複製 prompt」。會存下標了編號的截圖、每個標記的局部圖和 JSON（`~/.config/herdr-app/inspect/`），並把整段 prompt 複製到剪貼簿，貼到要交代的 agent 對話即可。區塊名稱是依版面設定推算的，截圖才是準確依據。
- terminal-visual 用 Vim 進入 terminal 選取模式，支援一般 terminal、Codex、Claude Code 和 agy 的歷史。

## 快捷鍵

macOS 沿用同一組 Ctrl／Ctrl+Shift 鍵位，只在 Files 檔案視窗多綁一個 Cmd+S（寫在 `manifest.json` 的 `keys_macos`，只有 `install.py` 在 macOS 上會合併）。以下 Ctrl 在 macOS 上就是 Control 鍵。

- Ctrl+Shift+M 開啟 agent manager。
- Ctrl+Shift+U 開啟 Tab Sort。
- Ctrl+W 再按 h/j/k/l 切換 panel 或 pane。
- Ctrl+Shift+V 在 terminal 開啟 Vim 選取模式。
- Ctrl+Shift+I 進入檢查模式（也可在命令面板搜尋「檢查」），Esc 不存直接離開。
- terminal 選取模式使用原生 Vim 動作、Ctrl+F、Ctrl+B、yy 和 Esc。
- Files 面板有焦點時：`a` 新增（結尾加 `/` 建立資料夾，可輸入 `a/b/c.txt`）、`r` 或 F2 改名、`yy` 複製、`x` 剪下、`p` 貼上到選取的資料夾（選到檔案時貼到它所在的資料夾）、`dd` 或 Delete 刪除（Enter 確認）。
- Files 的選取：單擊選中、雙擊開啟（資料夾展開）、點 › 展開資料夾；Shift+單擊或 Shift+j／k 選一段範圍、Ctrl+單擊（macOS 用 Cmd+單擊）加選；多選後 `yy`／`x`／`dd`、右鍵選單和拖曳都會一起處理，`p`（或 `pp`）貼上一次，Esc 取消多選。
- Files 標題列的「全部摺疊」圖示（在根目錄名稱旁）會一次收起所有展開的資料夾，選取會移到最上層的資料夾。
- Files 的 fzf：Ctrl+P（或標題列的放大鏡）用檔名找檔案，Ctrl+F 用內文關鍵字找（ripgrep，邊打邊搜，右側預覽捲到符合的那一行）。選中後 Enter 在檔案視窗開啟、Ctrl-V 用 Vim 開（內文搜尋會跳到該行）、Ctrl-R 在 Files 樹中定位、Esc 取消。會略過 .git、node_modules、dist、build 等資料夾；命令面板也有這兩個項目。
  需要 fzf 和 ripgrep：安裝 Files 時，安裝器會列出缺少的工具並詢問是否安裝（Windows 用 winget、macOS 用 Homebrew；`-InstallTools`／`--install-tools` 直接安裝，`-SkipTools`／`--skip-tools` 略過）。fzf 在 space 所在的機器上執行，遠端機器（例如透過 SSH 的 Mac）也要裝這兩個工具，沒裝時按 Ctrl+P 會顯示安裝指令。
- 檔案視窗：`i` 編輯、Ctrl+S 儲存（macOS 另可用 Cmd+S）、Ctrl+Q 或「完成」結束編輯、`v` 用 Vim 開、Esc 關閉視窗（沒在編輯時）。Vim 用 `:wq` 存檔離開、`:q!` 不存離開，離開後浮窗自動關閉。

## 套件內容

mods/、config/、fonts/ 和必要的 Material icons 會被安裝。Herdr 自動產生的 .d.ts、jsconfig.json、view.json、shared.json、window state 和 telemetry 不在套件內。

## 開發

在 repo 裡改 mod，讓同步工具把每次存檔複製到 Herdr，Herdr 就會熱重載；改完直接在 repo commit。

Windows 用 `tools/dev-sync.ps1`：

```powershell
pwsh tools/dev-sync.ps1          # 先同步一次，接著持續監看（Ctrl+C 結束）
pwsh tools/dev-sync.ps1 -Once    # 只同步一次
```

- 只會從 repo 單向同步到 `~/.config/herdr-app/mods/<mod>`。請只改 repo 裡的檔案，直接改 Herdr 那份的內容不會進 git。
- 啟動時如果 Herdr 那份有 repo 沒有的修改，工具會列出檔案並停止，不會覆蓋；把改動搬回 repo 後再執行，或加 `-Force` 以 repo 為準。只差換行符號（CRLF／LF）不算修改。
- 不要用 junction 或 symlink 把 Herdr 的 `mods` 連到 repo：Herdr 讀得到檔案，但收不到變更通知，不會熱重載。
- 也可以讓它在 Herdr 裡常駐。herdr-core 的環境不一定有 `pwsh` 的 PATH，所以在 repo 目錄用完整路徑啟動；`--outlive-parent` 讓它在啟動它的 terminal 關掉後繼續執行：

    ```powershell
    hc run --bg --keep --outlive-parent --name hc-custom-sync -- (Get-Command pwsh).Source -NoProfile -File "$PWD\tools\dev-sync.ps1"
    ```

macOS 用 `tools/dev-sync.py`（Python 3，沒有第三方套件；Python 標準函式庫沒有 macOS 的檔案事件 API，所以每 0.5 秒輪詢 repo 的修改時間）。行為與選項和上面相同：

```sh
python3 tools/dev-sync.py          # 先同步一次，接著持續監看（Ctrl+C 結束）
python3 tools/dev-sync.py --once   # 只同步一次
python3 tools/dev-sync.py --force  # Herdr 那份有 repo 沒有的修改時，以 repo 為準覆蓋
```

改了 `shared/platform.js` 之後跑 `python3 tools/check-shared.py --sync` 把它同步到各 mod；提交前跑 `python3 tools/check-shared.py` 檢查是否一致。

在 Herdr 裡常駐時，herdr-core 的 PATH 只有 `/usr/bin:/bin:/usr/sbin:/sbin`，所以用完整路徑：

```sh
hc run --bg --keep --outlive-parent --name hc-custom-sync -- /usr/bin/python3 "$PWD/tools/dev-sync.py"
```

## 分享前檢查

請不要把個人的 view.json、shared.json、window.json、terminal session、SSH 設定或 role/session records 一起分享。manager-view 和 terminal-visual 會在使用者自己的機器上讀取這些資料。
