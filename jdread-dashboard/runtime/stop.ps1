# 停掉后端：先停循环（serve.ps1），再停 node。顺序反了会被循环立刻重启。
$ErrorActionPreference = 'Continue'
$taskName = 'JDRead Screen Backend'
Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue

Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
  Where-Object { $_.CommandLine -like '*serve.ps1*' -and $_.ProcessId -ne $PID } |
  ForEach-Object { Write-Host ("停掉循环 PID " + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force }

Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*dev-server.mjs*' } |
  ForEach-Object { Write-Host ("停掉 node PID " + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force }

Write-Host '已停止。任务还在（下次登录仍会自起）；要彻底卸载跑 uninstall.ps1'
