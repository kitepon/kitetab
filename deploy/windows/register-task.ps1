# Run as the desktop user. conhost --headless: no console window appears (or takes focus) at logon.
# -UserDataDir (or KITETAB_CHROME_DIR) overrides the Chrome user data directory.
param([string]$UserDataDir = $env:KITETAB_CHROME_DIR)
if (-not $UserDataDir) { $UserDataDir = "$env:LOCALAPPDATA\Google\Chrome\User Data" }
$UserDataDir = $UserDataDir.TrimEnd('\')  # a trailing backslash would escape the closing quote
if ($UserDataDir.Contains('"')) { throw "unsupported character in path: $UserDataDir" }
$TaskName = 'kitetab'
$dir = (Resolve-Path "$PSScriptRoot\..\..").Path
$relay = Join-Path $dir 'relay.mjs'
$node = (Get-Command node.exe).Source
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name  # USERDOMAIN says WORKGROUP over SSH
# Stop-ScheduledTask ends only conhost, so also end the relay it started.
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine.Contains($relay) -and (Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User -eq $env:USERNAME } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -WorkingDirectory $dir -Argument "--headless `"$node`" `"$relay`" --user-data-dir `"$UserDataDir`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
"installed (Chrome data: $UserDataDir)"
"status: Get-ScheduledTaskInfo -TaskName $TaskName; test: npx kitetab ab --scope demo open https://example.com"
