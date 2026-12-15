# 注册"登录时自动拉起后端"的计划任务。不需要管理员：任务以当前用户、最低权限运行。
# 跑法： powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$taskName = 'JDRead Screen Backend'
$serve = Join-Path $root 'serve.ps1'

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $serve + '"')
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
# 默认 3 天后任务会被系统强制结束 —— 常驻服务必须取消时限
$settings.ExecutionTimeLimit = 'PT0S'
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings `
  -Principal $principal -Force -Description `
  '墨水屏信息大屏本机后端（1072x1448 JDRead1）。循环在 serve.ps1 里，日志在 runtime\logs。卸载： runtime\uninstall.ps1' | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Host "已注册并启动任务：$taskName（$env:USERNAME 登录时自动起）"

# 起来没有？给 12 秒确认，别让人以为装好了其实是端口没让开
$port = if ($env:PORT) { $env:PORT } else { '8787' }
$ok = $false
for ($i = 0; $i -lt 12; $i++) {
  Start-Sleep -Seconds 1
  try {
    Invoke-WebRequest -Uri ('http://127.0.0.1:' + $port + '/health') -UseBasicParsing -TimeoutSec 2 | Out-Null
    $ok = $true; break
  } catch { }
}
if (-not $ok) { Write-Host "警告：12 秒内 $port 没起来，看 runtime\logs\serve.log" -ForegroundColor Yellow; exit 1 }
Write-Host "本机自检通过：http://127.0.0.1:$port/health"

$rule = netsh advfirewall firewall show rule name="JDRead Screen $port" 2>$null | Select-String 'JDRead'
if ($rule) {
  Write-Host "防火墙放行规则已在（JDRead Screen $port）"
} else {
  Write-Host ''
  Write-Host "还差最后一步：双击 runtime\防火墙放行.bat 并在 UAC 点『是』。" -ForegroundColor Yellow
  Write-Host "不加这条，局域网里的电纸书连不上 8787（本机能开是因为本机回环不过防火墙）。"
}
