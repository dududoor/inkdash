# 看后端活没活：任务状态、端口、局域网地址、日志尾巴。
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$taskName = 'JDRead Screen Backend'
$port = if ($env:PORT) { $env:PORT } else { '8787' }
# 设备里写死的地址在 Cfg.java 的 DEFAULT_URL，改这里等于改"屏该连谁"
$devUrl = (Select-String -Path (Join-Path $root '..\app\src\com\muse\inkdash\Cfg.java') -Pattern 'DEFAULT_URL\s*=\s*"([^"]+)"' |
  Select-Object -First 1).Matches.Groups[1].Value

$t = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($t) {
  # PS 5.1 的 Get-ScheduledTaskInfo 没有 State 属性，状态只能从任务对象上取；
  # 上一次写成 $i.State，结果状态永远打印成空白，看着像"任务没在跑"。
  $i = Get-ScheduledTaskInfo -TaskName $taskName
  Write-Host ("任务      : {0}  状态={1}  上次运行={2}  返回码={3}" -f $taskName, $t.State, $i.LastRunTime, ('0x{0:X}' -f $i.LastTaskResult))
} else {
  Write-Host '任务      : 未安装（跑 install.ps1）'
}

$listen = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
Write-Host ("端口 {0}    : {1}" -f $port, $(if ($listen) { '在听 ' + $listen.LocalAddress } else { '没人听' }))

$ip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
  Sort-Object InterfaceMetric | Select-Object -First 1).IPAddress
Write-Host ("本机 IPv4   : $ip")
Write-Host ("设备指向    : $devUrl")
if ($devUrl -notlike ('http://' + $ip + ':*')) {
  Write-Host '           ^^ 不一致：要么在路由器上把本机 IP 固定下来，要么改 Cfg.java 重新装机' -ForegroundColor Yellow
}

try {
  Invoke-WebRequest -Uri ('http://' + $ip + ':' + $port + '/health') -UseBasicParsing -TimeoutSec 3 | Out-Null
  Write-Host "局域网自检: http://$ip`:$port/health 通"
} catch {
  Write-Host "局域网自检: 从本机用 $ip 访问不通 —— 多半是防火墙没放行" -ForegroundColor Yellow
}

$log = Join-Path $root 'logs\serve.log'
if (Test-Path $log) {
  Write-Host ''
  Write-Host '--- serve.log 最后 8 行 ---'
  Get-Content $log -Tail 8
}
