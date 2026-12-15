# 把 EasyTouch 悬浮球放回版面上那块空白，或者改回你喜欢的坐标。
#
# 为什么要这个脚本：悬浮球不是被删了，是被"拖到右边缘 → 边缘隐藏"了。
# 实测证据：窗口还在（WM.LayoutParams{(982,955)(90x90)}），但 mViewVisibility=0x8(GONE)，
# 而 982+90=1072 正好贴死屏幕右边界。应用本身 enabled=1，进程也没死。
# EasyTouch 拖完一定要靠边吸附，所以拖一次就藏一次 —— 藏了跑这个就行。
#
# 默认坐标 796,1150 是量出来的，不是猜的：
#   井字棋网格 tttGrid 右边界 = 798（side 受带高限制，174px，居中在 c3=574..849 里）
#   配置二维码列 c4 左内缩 = 861 + PAD(20) = 881
#   中间这条 83px 的缝由 MID_GAP/QR_COL_W/PAD 三个常量决定，跟当天内容无关，
#   所以它是这块满载版面上唯一"永远空着"的竖槽。
#   球体本身在 90x90 窗口里实测占 81x81、左上偏移 (4,5)，所以窗口放 796 → 球体 800..880，
#   左右各留 2px，压不到网格也压不到二维码模块。
#
# 注意：这里只改坐标，绝不对 com.shere.assistivetouch 做任何 pm disable。
param(
  [int]$X = 796,
  [int]$Y = 1150,
  [string]$Serial = 'DEVICE-SERIAL',
  [switch]$Quiet
)

$ErrorActionPreference = 'Stop'
$adb = Join-Path $PSScriptRoot '..\platform-tools\adb.exe'
if (-not (Test-Path $adb)) { throw "找不到 adb：$adb" }
$P = '/data/data/com.shere.assistivetouch/shared_prefs/et_service_pref.xml'
$dev = @()
if ($Serial) { $dev = @('-s', $Serial) }

function Sh([string]$cmd) { & $adb @dev shell $cmd }

if ($X + 90 -gt 1072 -or $Y + 90 -gt 1448 -or $X -lt 0 -or $Y -lt 0) {
  throw "坐标越界：窗口 90x90 要留在 1072x1448 里（贴边会被自动隐藏）"
}

# 1) 取回偏好文件。直接 su cat，别用 pull —— pull 以 shell 身份跑，读不到 /data/data。
#    adb shell 会掺进 \r，不剥掉推回去会让 SharedPreferences 解析失败。
$raw = (Sh "su -c 'cat $P'") -join "`n"
$raw = $raw -replace "`r", ''
if ($raw -notmatch 'key_float_button_x') { throw '没读到 key_float_button_x，设备或路径不对' }

# 2) 改坐标。用正则而不是拼整个文件，其它键（搜索热词、通知设置）原样保留。
$new = $raw -replace 'key_float_button_x" value="[0-9]*"', ('key_float_button_x" value="' + $X + '"')
$new = $new -replace 'key_float_button_y" value="[0-9]*"', ('key_float_button_y" value="' + $Y + '"')

# 3) 落盘必须是 UTF-8 无 BOM + LF，否则 Android 那边读不出来
$tmpLocal = Join-Path $env:TEMP 'et_service_pref.xml'
[IO.File]::WriteAllText($tmpLocal, $new, (New-Object Text.UTF8Encoding $false))

# 4) 先推到 world 可写的 /data/local/tmp，再以 root 拷回应用私有目录并还原属主。
#    直接管道喂 su -c 'cat > 文件' 会被 PowerShell 的行尾和编码搅坏。
Sh "su -c 'rm -f /data/local/tmp/et_pref.xml'" | Out-Null
& $adb @dev push $tmpLocal /data/local/tmp/et_pref.xml | Out-Null
Sh "su -c 'cp /data/local/tmp/et_pref.xml $P && chown u0_a15:u0_a15 $P && chmod 660 $P && rm -f /data/local/tmp/et_pref.xml'" | Out-Null

# 5) 杀掉进程让保活重启 —— 它一定会重启（KingRoot 的保活），重启时才会重新读文件。
#    不杀的话内存里那份旧坐标会在下次保存时把文件覆盖回去。
#    必须用 busybox ps：Android 自带的 ps 第一列是用户名（u0_a15），拿不到 pid；
#    busybox ps 第一列才是 pid。
$pids = @()
foreach ($l in (Sh "su -c 'busybox ps'")) {
  if ($l -match '\bshere\b' -and $l -match '^\s*(\d+)') { $pids += $Matches[1] }
}
if ($pids.Count) { Sh ("su -c 'kill -9 " + ($pids -join ' ') + "'") | Out-Null }
Write-Output ("已杀掉 " + $pids.Count + " 个 assistivetouch 进程，等保活把它拉起来…")
Start-Sleep -Seconds 12

# 6) 验证：窗口坐标 + 可见性。0x0 才是真的显示出来了，0x8 还是隐藏的。
$win = (Sh "dumpsys window windows") -join "`n" -replace "`r", ''
$m = [regex]::Matches($win, 'mAttrs=WM\.LayoutParams\{\((\d+),(\d+)\)\(90x90\)[^}]*\}')
if (-not $m.Count) { Write-Output '没找到 90x90 的悬浮球窗口，可能服务还没起来，再跑一次'; exit 1 }
$hit = $null
foreach ($g in $m) {
  Write-Output ("悬浮球窗口在 " + $g.Groups[1].Value + "," + $g.Groups[2].Value)
  if ([int]$g.Groups[1].Value -eq $X -and [int]$g.Groups[2].Value -eq $Y) { $hit = $g }
}
if (-not $hit) { Write-Output ("窗口还没落到 " + $X + "," + $Y + "，多半是保活拉起得太快、抢在写文件之前。再跑一次。"); exit 1 }
if ($win -match 'com\.shere\.assistivetouch[\s\S]{0,900}?mViewVisibility=0x0') {
  Write-Output "mViewVisibility=0x0，球已经显示出来了。"
} else {
  Write-Output "窗口还是 GONE。别用手拖它（拖完一定靠边隐藏），再跑一次这个脚本。"
}
Write-Output ''
if (-not $Quiet) { Read-Host '按回车关闭本窗口' }
