# Remove the logon task and stop its relay. The endpoint file is left in place.
$TaskName = 'kitetab'
$relay = Join-Path (Resolve-Path "$PSScriptRoot\..\..").Path 'relay.mjs'
# Stop-ScheduledTask ends only conhost, so also end the relay it started.
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine.Contains($relay) -and (Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User -eq $env:USERNAME } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }
'uninstalled'
