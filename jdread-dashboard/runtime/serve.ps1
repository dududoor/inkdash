# JDRead 墨水屏信息大屏 —— 本机常驻后端
#
# 为什么不是 Windows 服务：装服务要管理员，而且这台机器上我们连防火墙规则都加不了。
# 所以真正的进程由"登录时触发"的计划任务拉起这个循环，循环本身不退出：
#   node 崩了 -> 退避重启；任务被系统杀掉 -> 任务的 RestartCount 再把循环拉起来。
#
# 手动跑一次看日志： powershell -NoProfile -ExecutionPolicy Bypass -File serve.ps1
# 停： runtime\stop.ps1     装成开机自启： runtime\install.ps1（需要管理员，会自己弹 UAC）

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$server = Join-Path $root '..\worker\dev-server.mjs'
$node = Join-Path $root 'node.exe'
$logDir = Join-Path $root 'logs'
$port = if ($env:PORT) { $env:PORT } else { '8787' }
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Log($m) {
  $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '  ' + $m
  Add-Content -Path (Join-Path $logDir 'serve.log') -Value $line -Encoding UTF8
  Write-Host $line
}

function Trim-Log($file, $maxKb) {
  if (Test-Path $file) {
    if ((Get-Item $file).Length -gt $maxKb * 1KB) {
      $keep = Get-Content $file -Tail 500
      Set-Content -Path ($file + '.1') -Value $keep -Encoding UTF8
      Set-Content -Path $file -Value '' -Encoding UTF8
    }
  }
}

function Get-LanIp {
  # 不用 Get-NetIPAddress / DNS：这台机器上 WMI 偶尔会卡 30 秒以上，循环还没起 node 就像死了一样。
  try {
    $ips = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
      Where-Object { $_.OperationalStatus -eq 'Up' -and $_.NetworkInterfaceType -ne 'Loopback' } |
      ForEach-Object { $_.GetIPProperties().UnicastAddresses } |
      Where-Object { $_.Address.AddressFamily -eq 'InterNetwork' } |
      ForEach-Object { $_.Address.ToString() } |
      Where-Object { $_ -notlike '169.254.*' -and $_ -ne '127.0.0.1' }
    $ip = $ips | Where-Object { $_ -like '10.*' -or $_ -like '192.168.*' -or $_ -like '172.*' } | Select-Object -First 1
    if (-not $ip) { $ip = $ips | Select-Object -First 1 }
    if ($ip) { return [string]$ip }
  } catch { }
  ''
}

if (-not (Test-Path $node)) {
  # 退路：万一 runtime\node.exe 被删，用 Qoder 自带的 Electron 顶一下。
  # 只当兜底 —— 它的防火墙规则是按版本号路径放的，Qoder 一升级就失效，所以不能当常规运行时。
  $qoder = Get-ChildItem "$env:LOCALAPPDATA\Programs\Qoder CN\.qoder-versions\*\Qoder CN.exe" -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending | Select-Object -First 1
  if (-not $qoder) { Log 'FATAL 找不到 runtime\node.exe，也没有 Qoder 可兜底'; exit 1 }
  $node = $qoder.FullName
  $env:ELECTRON_RUN_AS_NODE = '1'
  Log "警告：改用 Qoder 自带运行时 $node（升级后会断，请尽快恢复 runtime\node.exe）"
}

# 后台默认对内网敞开（沿用 dev-server 的 ADMIN_OPEN=1）。想锁住就在 runtime\admin-token.txt
# 里写一行口令 —— 一旦有口令，index.js 的 authorized() 会优先走口令，ADMIN_OPEN 自动失效。
$tokenFile = Join-Path $root 'admin-token.txt'
if (Test-Path $tokenFile) {
  $t = (Get-Content $tokenFile -Raw).Trim()
  if ($t) { $env:ADMIN_TOKEN = $t; Log '后台已加口令（runtime\admin-token.txt）' }
}

Log "循环启动（PID $PID），端口 $port"
$lastIp = $null
while ($true) {
  $ip = Get-LanIp
  if ($ip -ne $lastIp) {
    # 设备里写死的是 Cfg.DEFAULT_URL 那个地址，IP 一漂屏就停在最后一帧。
    # 与其让人去猜"为什么屏不动了"，不如在日志里把每次的 IP 都留下。
    Log "本机 IPv4 = $ip   设备应当指向 http://${ip}:$port/screen.json"
    $lastIp = $ip
  }

  $t0 = Get-Date
  $nodeLog = Join-Path $logDir ('node-' + (Get-Date -Format 'yyyyMM') + '.log')
  Log "启动 node $server $port"
  # 不要用 `& $node ... | ForEach-Object`：外部强杀 node 时 PowerShell 可能一直等不到管道 EOF，
  # 循环就永久卡在这一轮（2026-10-20 实测：kill 后看门狗再不重启）。让 cmd 直接重定向追加。
  & cmd.exe /d /c "`"$node`" `"$server`" $port >> `"$nodeLog`" 2>&1"
  $ran = [int]((Get-Date) - $t0).TotalSeconds
  Trim-Log $nodeLog 4096
  Trim-Log (Join-Path $logDir 'serve.log') 1024

  if ($ran -lt 10) {
    # 活不过 10 秒基本只有两种：端口被占（前台还开着一个 dev-server）或代码抛了。
    # 不退避就会在这里疯狂重启刷日志。
    Log "node 只活了 $ran 秒，判定为启动失败，30 秒后重试（先查端口占用：$port）"
    Start-Sleep -Seconds 30
  } else {
    Log "node 退出（跑了 $ran 秒），5 秒后重启"
    Start-Sleep -Seconds 5
  }
}
