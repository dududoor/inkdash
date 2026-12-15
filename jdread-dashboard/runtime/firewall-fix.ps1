# 把这台机器上为墨水屏项目自动生成的入站放行规则收紧。需要管理员；本机 UAC 是
# "管理员静默提权"（ConsentPromptBehaviorAdmin=0），所以不会弹确认框，只会另开一个管理员窗口。
#
# 为什么要跑这个：第一次启动 node / adb 时 Windows 弹框，点"允许"之后生成的规则是
# "任何端口 + 任何远程 IP + 公用网络也生效"，等于把这台机器对整个互联网敞开入站。
# 这里分两种收法：
#   node.exe 的两条  → 删掉，换成只开 TCP 8787、只允许同局域网（remoteip=LocalSubnet）
#   adb.exe  的两条  → 删掉，换成按程序 + 只允许同局域网的 TCP/UDP 各一条
#
# 为什么 8787 按端口放行而不按程序放行：程序规则记的是完整路径，Qoder 那几条就是钉死在
# .qoder-versions\0.4.8\ 上的，版本一升级规则就作废、屏悄悄不再更新。端口规则跟
# 运行时文件无关，换 node 版本、挪文件夹都不受影响。
# adb 反过来不需要这条待遇：它根本不需要入站（PC 是主动连设备 5555 的一方，USB 更不经过
# 防火墙），保留一条窄规则只是给"以后要无线调试"留门，删了也不会影响现在的 adb。
#
# 注意：这两类自动规则里，adb 那两条是"遵从用户"型（名字形如 UDP Query User{GUID}...），
# Set-NetFirewallRule 拒绝修改其条件（0x80070057），只能整条删除后重建。

param([switch]$Quiet)   # 由脚本自动调用时传，跑完不卡在"按回车"上

$RuleName = 'JDRead Screen 8787'

$admin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()
  ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
  $cli = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'))
  if ($Quiet) { $cli += '-Quiet' }
  Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $cli
  exit
}

# 提权之后是另开一个窗口跑的，出错时窗口一闪而过什么都看不见（第一次就是这样白跑）。
# 所以把整段过程录进日志，跑完直接看文件。
New-Item -ItemType Directory -Path (Join-Path (Split-Path $PSCommandPath) 'logs') -Force | Out-Null
Start-Transcript -Path (Join-Path (Split-Path $PSCommandPath) 'logs\firewall.log') -Append | Out-Null
$ErrorActionPreference = 'Continue'
Write-Output ('===== ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' 以管理员运行 =====')

$bad = Get-NetFirewallApplicationFilter -Program '*jdread-dashboard\runtime\node.exe*' -ErrorAction SilentlyContinue |
  Get-NetFirewallRule
if ($bad) {
  $bad | ForEach-Object { Write-Output ("删除宽规则: " + $_.DisplayName) }
  Remove-NetFirewallRule -InputObject $bad
} else {
  Write-Output '没有发现按程序放行的宽规则'
}

netsh advfirewall firewall delete rule name=$RuleName | Out-Null
$add = netsh advfirewall firewall add rule name=$RuleName dir=in action=allow protocol=TCP localport=8787 profile=any remoteip=LocalSubnet
Write-Output $add

$chk = netsh advfirewall firewall show rule name=$RuleName | Out-String
if ($chk -match 'LocalSubnet') {
  Write-Output '完成：只有局域网里的设备能连 8787，公网进不来。'
} else {
  Write-Output '规则没加上，把上面的输出发给我。'
}

# adb 那两条不能原地收窄：它们是当年点"允许"时 Windows 生成的"遵从用户"规则
# （名字形如 UDP Query User{GUID}...），Set-NetFirewallRule 明确拒绝改它的条件
# （0x80070057）。所以只能删掉再建一条等价的窄规则。
# 为什么 adb 保留按程序放行而 8787 改成按端口：adb 没有固定端口、也不需要入站，
# 按程序收窄到局域网已经足够；而 node 那条必须活过"换运行时文件/挪文件夹"，只能按端口。
$adbPath = (Resolve-Path (Join-Path (Split-Path $PSCommandPath) '..\platform-tools\adb.exe') -ErrorAction SilentlyContinue).Path
if ($adbPath) {
  $adb = Get-NetFirewallApplicationFilter -Program '*platform-tools\adb.exe*' -ErrorAction SilentlyContinue |
    Get-NetFirewallRule
  if ($adb) {
    $adb | ForEach-Object { Write-Output ('删除 adb 宽规则: ' + $_.Name) }
    Remove-NetFirewallRule -InputObject $adb
  } else {
    Write-Output '没有 adb 的按程序放行规则'
  }
  foreach ($proto in @('TCP', 'UDP')) {
    $rn = 'JDRead adb ' + $proto
    netsh advfirewall firewall delete rule name=$rn | Out-Null
    netsh advfirewall firewall add rule name=$rn dir=in action=allow protocol=$proto `
      program=$adbPath remoteip=LocalSubnet profile=any | Out-Null
    Write-Output ('重建 ' + $rn + '（仅局域网）')
  }
} else {
  Write-Output '找不到 platform-tools\adb.exe，跳过 adb 规则'
}

Write-Output ''
Write-Output '电纸书应当还能打开 http://192.0.2.10:8787/screen.json ；不能的话跑 runtime\status.ps1'
Stop-Transcript | Out-Null
if (-not $Quiet) { Read-Host '按回车关闭本窗口' }
