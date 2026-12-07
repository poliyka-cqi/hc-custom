" A scratch buffer backed by a terminal snapshot. Load no files, modelines,
" user configuration, viminfo, swap, or plugins from the source workspace.
set nocompatible nomodeline noswapfile nobackup noundofile encoding=utf-8
let s:platform = get(get(g:, 'herdr_copy', {}), 'platform', '')
if empty(s:platform)
  let s:platform = (has('win32') || has('win64') || has('win32unix')) ? 'windows' : (has('mac') || has('macunix') ? 'macos' : 'linux')
endif
if s:platform ==# 'windows'
  set shell=/usr/bin/sh shellcmdflag=-c
else
  set shell=/bin/sh shellcmdflag=-c
endif
setlocal buftype=nofile bufhidden=wipe nobuflisted modifiable
set wrap nolinebreak nonumber norelativenumber noshowmode noshowcmd laststatus=2
set shortmess+=I selection=inclusive virtualedit=onemore
let b:history_label = '目前畫面'
set statusline=VIM\ 選擇模式\ ·\ %{b:history_label}%=\ yy\ 複製\ \ Esc\ 離開\ \ %l/%L:%v\ 
set termguicolors
highlight Normal ctermbg=NONE guibg=NONE
highlight Visual cterm=NONE ctermbg=3 ctermfg=0 gui=NONE guibg=#B39436 guifg=#151512
highlight EndOfBuffer ctermfg=8 guifg=#4A4D50
highlight CopyCursor ctermbg=11 ctermfg=0 guibg=#F4CA4F guifg=#151512
highlight StatusLine cterm=NONE gui=NONE guifg=#F4CA4F guibg=#25272B

function! s:Hc() abort
  let hc = get(get(g:, 'herdr_copy', {}), 'hc', '')
  if !empty(hc) | return hc | endif
  let found = exepath('hc')
  if !empty(found) | return found | endif
  if s:platform !=# 'windows'
    for p in [expand('~/.local/bin/hc'), expand('~/.local/share/herdr-core/current/Contents/MacOS/herdr-core'), '/opt/homebrew/bin/hc', '/usr/local/bin/hc']
      if executable(p) | return p | endif
    endfor
  endif
  return ''
endfunction

function! s:Read(lines) abort
  let cmd = shellescape(s:Hc()) . ' read --json ' . shellescape(g:herdr_copy.source)
  if a:lines > 0
    let cmd .= ' --lines ' . a:lines
  endif
  let result = system(cmd)
  if v:shell_error | throw '無法讀取 terminal 文字' | endif
  return json_decode(result)
endfunction

let s:reader = expand('<sfile>:p:h') . '/conversation.py'
function! s:Conversation(session) abort
  if empty(a:session) | return [] | endif
  let request = shellescape(json_encode(a:session))
  let machine = matchstr(g:herdr_copy.source, '^[^/]\+\ze/')
  if empty(machine)
    let pycmd = get(get(g:, 'herdr_copy', {}), 'python', s:platform ==# 'windows' ? 'python' : 'python3')
    let python = executable(pycmd) && pycmd =~# '[\\/]' ? pycmd : exepath(pycmd)
    if empty(python) && s:platform !=# 'windows'
      for p in ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3']
        if executable(p) | let python = p | break | endif
      endfor
    endif
    if empty(python) | return [] | endif
    let cmd = shellescape(python) . ' -I ' . shellescape(s:reader) . ' ' . request
  else
    let cmd = shellescape(s:Hc()) . ' exec --on ' . shellescape(machine)
          \ . ' -i -- python3 -I - ' . request . ' < ' . shellescape(s:reader)
  endif
  let history = systemlist(cmd)
  return v:shell_error ? [] : history
endfunction

" Map Herdr's wrapped cell rows to Vim logical lines and virtual columns.
function! s:Rows(line) abort
  return max([1,(strdisplaywidth(a:line) + s:cols - 1) / s:cols])
endfunction
function! s:Location(row, col) abort
  let row = max([0,a:row])
  for i in range(len(s:lines))
    let height = s:heights[i]
    if row < height
      return [i+1, virtcol2col(0, i+1, row*s:cols + a:col + 1)]
    endif
    let row -= height
  endfor
  return [line('$'), strlen(getline('$'))+1]
endfunction

function! s:Cursor() abort
  if exists('w:copy_cursor') | call matchdelete(w:copy_cursor) | endif
  let w:copy_cursor = matchaddpos('CopyCursor', [[line('.'),col('.'),max([1,strlen(matchstr(strpart(getline('.'),col('.')-1),'^.'))])]], 15)
endfunction

" Keep text off the command line; write UTF-8 through standard input.
function! s:CopyExit() abort
  if s:platform ==# 'windows'
    let script = '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false); Set-Clipboard -Value ([Console]::In.ReadToEnd()) -ErrorAction Stop'
    call system('powershell.exe -NoProfile -NonInteractive -Command ' . shellescape(script), getreg('z', 1))
    if v:shell_error
      echohl ErrorMsg | echo 'Windows 剪貼簿寫入失敗，可以再按 yy' | echohl None
      return
    endif
  elseif s:platform ==# 'macos'
    call system('LC_ALL=en_US.UTF-8 /usr/bin/pbcopy', getreg('z', 1))
    if v:shell_error
      echohl ErrorMsg | echo '剪貼簿寫入失敗，可以再按 yy' | echohl None
      return
    endif
  else
    call system('wl-copy 2>/dev/null || xclip -selection clipboard', getreg('z', 1))
    if v:shell_error
      echohl ErrorMsg | echo '剪貼簿寫入失敗，可以再按 yy' | echohl None
      return
    endif
  endif
  qall!
endfunction
nnoremap <silent> yy "zyy<Cmd>call <SID>CopyExit()<CR>
xnoremap <silent> yy "zy<Cmd>call <SID>CopyExit()<CR>
nnoremap <silent> <Esc> <Cmd>qall!<CR>
xnoremap <silent> <Esc> <Cmd>qall!<CR>

" In Visual mode t/T still accept a Vim character target. Quoted text extends
" that grammar to a literal string on this line. Keep the visual anchor intact.
function! s:Till(backwards) abort
  let ch = getcharstr()
  if ch ==# "\<Esc>" | return "\<Ignore>" | endif
  if !a:backwards && ch ==# 'H' | return '0' | endif
  if !a:backwards && ch ==# 'L'
    return "\<Cmd>call cursor(line('.'),max([1,strlen(getline('.'))]))\<CR>"
  endif
  if ch !=# '"'
    return (a:backwards ? 'T' : 't') . ch
  endif
  let needle = ''
  while 1
    echo '尋找 "' . needle . '"'
    let ch = getcharstr()
    if ch ==# "\<Esc>" | return "\<Ignore>" | endif
    if ch ==# '"' || ch ==# "\<CR>" | break | endif
    if ch ==# "\<BS>" || ch ==# "\<Del>"
      let needle = strcharpart(needle,0,max([0,strchars(needle)-1]))
    elseif ch ==# "\<C-V>"
      let needle .= getcharstr()
    elseif strchars(ch) == 1
      let needle .= ch
    endif
  endwhile
  if empty(needle) | return "\<Ignore>" | endif
  let text = getline('.')
  let index = col('.')-1
  for n in range(v:count1)
    if a:backwards
      let index = strridx(strpart(text,0,index), needle)
    else
      let index = stridx(text, needle, index + (n ? strlen(needle) : 1))
    endif
    if index < 0
      echo '這一行找不到「' . needle . '」'
      return "\<Ignore>"
    endif
  endfor
  let dest = a:backwards ? index + strlen(needle) : byteidx(text, charidx(text,index)-1)
  return "\<Cmd>call cursor(line('.')," . (dest+1) . ")\<CR>"
endfunction
xnoremap <expr> t <SID>Till(0)
xnoremap <expr> T <SID>Till(1)

if exists('g:herdr_copy')
try
  let s:cols = max([1,g:herdr_copy.cols])
  let s:screen = split(s:Read(0).text, "\n", 1)
  let s:lines = s:screen
  let s:base = g:herdr_copy.history
  let s:session = get(g:herdr_copy,'session',v:null)
  let s:prefix = s:Conversation(s:session)
  " A popup, a replaced pane or a newly attached desktop may report zero rows
  " even when the owning core still retains normal terminal scrollback.
  if empty(s:prefix) || s:base > 0
    try
      let s:history = s:Read(empty(s:session) ? max([100000,s:base]) : max([2000,s:base]))
      if index(['history','stitched'], s:history.how) >= 0
        let s:lines = split(s:history.text,"\n",1)
        if len(s:lines) > len(s:screen) | let b:history_label = '終端歷史' | endif
      endif
    catch
      " The machine can disconnect after the first read. Keep the snapshot.
    endtry
  endif
  if empty(s:lines) | let s:lines = [''] | endif
  let s:heights = map(copy(s:lines), 's:Rows(v:val)')
  let s:base -= reduce(s:heights,{a,b -> a+b},0) - reduce(map(copy(s:screen),'s:Rows(v:val)'),{a,b -> a+b},0)
  call setline(1,s:lines)
  let s:at = type(g:herdr_copy.at) == v:t_dict ? g:herdr_copy.at : {'row':s:base,'col':0}
  let [s:lnum,s:col] = s:Location(s:at.row-s:base,s:at.col)
  let s:top = s:Location(g:herdr_copy.top-s:base,0)[0]
  " Prepending after mapping keeps the cursor anchored to the live screen.
  if !empty(s:prefix)
    call add(s:prefix, '── ' . b:history_label . ' ──')
    call append(0,s:prefix)
    let s:lnum += len(s:prefix)
    let s:top += len(s:prefix)
    let s:agent = {'codex':'Codex','claude':'Claude','agy':'agy'}[s:session.kind]
    let b:history_label = s:agent . ' 對話＋' . (b:history_label ==# '終端歷史' ? '終端歷史' : '畫面')
  endif
  call winrestview({'lnum':s:lnum,'col':max([0,s:col-1]),'topline':s:top})
catch
  call setline(1,'無法開啟 terminal 快照：' . v:exception)
endtry
endif
setlocal nomodified nomodifiable readonly
autocmd CursorMoved,WinEnter * call <SID>Cursor()
if exists('*echoraw')
  autocmd VimEnter * call echoraw("\e]12;#F4CA4F\x07")
endif
call s:Cursor()
