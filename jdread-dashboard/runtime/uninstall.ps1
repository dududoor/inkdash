# 卸载：停进程 + 删计划任务。防火墙那条规则要管理员才能删，脚本会把命令打给你。
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
& (Join-Path $root 'stop.ps1')
Unregister-ScheduledTask -TaskName 'JDRead Screen Backend' -Confirm:$false -ErrorAction SilentlyContinue
Write-Host '计划任务已删除。'
Write-Host '想连防火墙规则一起去掉，用管理员命令行跑：'
Write-Host '  netsh advfirewall firewall delete rule name="JDRead Screen 8787"'
