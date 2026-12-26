param([Parameter(Mandatory=$true)][ValidateSet('load','reload','errors','remove')][string]$Operation,[string]$ExtensionId,[string]$Path)
$ErrorActionPreference='Stop'
if($PSVersionTable.PSVersion.Major -lt 7){throw 'KiteTab MCP helper requires PowerShell 7+'}
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$JExt='拡張機能'; $JBack='戻る'; $JLoad='パッケージ化されていない拡張機能を読み込む'
$JFolder='フォルダー'; $JChoose='フォルダーの選択'; $JReload='再読み込み'; $JErrors='エラー'; $JWarnings='警告'; $JRemove='削除'
function Result($ok,$data=$null,$error=$null){[pscustomobject]@{ok=$ok;operation="extension.dev.$Operation";data=$data;error=$error}|ConvertTo-Json -Depth 8 -Compress}
function Desc($r){$r.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)}
function ChromeWindow{$root=[System.Windows.Automation.AutomationElement]::RootElement;for($try=0;$try -lt 25;$try++){foreach($w in $root.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.Condition]::TrueCondition)){if($w.Current.ClassName -eq 'Chrome_WidgetWin_1' -and $w.Current.Name -match "^($JExt|Extensions)"){return $w}};Start-Sleep -Milliseconds 200};throw 'chrome://extensions must be open in a Chrome window'}
function ForegroundHandle([IntPtr]$handle){
  Add-Type -Namespace KiteTabMCP -Name Win32 -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int c); [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);' -ErrorAction SilentlyContinue
  if([KiteTabMCP.Win32]::IsIconic($handle)){[void][KiteTabMCP.Win32]::ShowWindow($handle,9)}
  [void][KiteTabMCP.Win32]::SetForegroundWindow($handle);Start-Sleep -Milliseconds 200
}
# Chrome's native confirmation dialog is its own window. Its buttons act only while that dialog is in the
# foreground, and activating the browser window instead dismisses it.
function Confirm($button){
  $walker=[System.Windows.Automation.TreeWalker]::ControlViewWalker;$owner=$button
  while($owner -and -not $owner.Current.NativeWindowHandle){$owner=$walker.GetParent($owner)}
  if($owner){ForegroundHandle ([IntPtr]$owner.Current.NativeWindowHandle)}
  $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function InvokeNamed($r,[string]$name){foreach($e in (Desc $r)){$p=$null;if($e.Current.Name -eq $name -and $e.Current.IsEnabled -and $e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$p)){$p.Invoke();return $true}};return $false}
# The card name is its heading; the version line under it can be any version_name text.
function CardName($siblings,[int]$start){for($i=$start-1;$i -ge 0;$i--){$c=$siblings[$i].Current;if($c.Name -match '^ID: [a-p]{32}$'){break};if($c.LocalizedControlType -match '^(見出し|heading)$'){return $c.Name}};return $null}
# Errors view rows: errors and warnings, without the headings, the clear buttons and the source pane.
function ErrorEntry([bool]$isText,[string]$name,[string]$extensionName){
  if($name -ceq $extensionName -or ($isText -and $name.Contains("`n")) -or $name -match "^($JErrors|$JWarnings|Errors|Warnings)$|消去|すべてクリア|Clear all"){return $false}
  return $name -match "Error|Warning|failed|ERR_|Exception|lastError|$JErrors|$JWarnings"
}
try{
  $w=ChromeWindow
  if($Operation -eq 'load'){
    if(-not $Path){throw 'Path is required'};$resolved=(Resolve-Path -LiteralPath $Path).Path;if(-not(Test-Path -LiteralPath(Join-Path $resolved 'manifest.json') -PathType Leaf)){throw 'manifest.json not found'}
    $root=[System.Windows.Automation.AutomationElement]::RootElement;$before=@();foreach($x in $root.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.Condition]::TrueCondition)){if($x.Current.Name -match 'directory' -or $x.Current.ClassName -eq '#32770'){$before+=$x.Current.NativeWindowHandle}}
    if(-not(InvokeNamed $w $JLoad)){if(-not(InvokeNamed $w 'Load unpacked')){throw 'Load unpacked control not found'}};Start-Sleep -Milliseconds 400
    $dialog=$null;foreach($x in $root.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.Condition]::TrueCondition)){if(($x.Current.Name -match 'directory' -or $x.Current.ClassName -eq '#32770') -and $before -notcontains $x.Current.NativeWindowHandle){$dialog=$x;break}};if(-not$dialog){foreach($x in(Desc $w)){if(($x.Current.Name -match 'directory' -or $x.Current.ClassName -eq '#32770') -and $before -notcontains $x.Current.NativeWindowHandle){$dialog=$x;break}}}
    if(-not $dialog){throw 'Extension directory picker not found'};$edit=$null;$choose=$null;foreach($e in(Desc $dialog)){if($e.Current.ControlType -eq [System.Windows.Automation.ControlType]::Edit -and $e.Current.Name -match "($JFolder|Folder)"){$edit=$e};if($e.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $e.Current.Name -match "($JChoose|Select Folder)"){$choose=$e}}
    if(-not$edit -or -not$choose){throw 'Folder picker controls not found'};$edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($resolved);$choose.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke();Result $true @{path=$resolved};exit 0
  }
  if(-not$ExtensionId){throw 'ExtensionId is required'};$idText="ID: $ExtensionId";$anchor=$null;foreach($e in(Desc $w)){if($e.Current.Name -eq $idText){$anchor=$e;break}}
  if(-not$anchor){if(InvokeNamed $w $JBack){Start-Sleep -Milliseconds 300}elseif(InvokeNamed $w 'Back'){Start-Sleep -Milliseconds 300};foreach($e in(Desc $w)){if($e.Current.Name -eq $idText){$anchor=$e;break}}}
  if(-not$anchor){throw "Extension id not found: $ExtensionId"};$group=[System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($anchor);if(-not$group){throw 'Extensions group not found'};$siblings=@(Desc $group);$start=-1;for($i=0;$i -lt $siblings.Count;$i++){if($siblings[$i].Current.Name -eq $idText){$start=$i;break}};if($start -lt 0){throw 'Extension id sequence not found'};$extensionName=CardName $siblings $start
  if($Operation -eq 'remove' -and -not $extensionName){throw 'Extension name unavailable; nothing was clicked'}
  if($Operation -eq 'remove' -and $extensionName){foreach($x in(Desc $w)){if($x.Current.Name -like "*$extensionName*" -and $x.Current.Name -match '(削除|Remove)'){$dialog=$x;for($d=0;$d -lt 4 -and $dialog;$d++){$buttons=@((Desc $dialog)|Where-Object{$_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and ($_.Current.Name -eq $JRemove -or $_.Current.Name -eq 'Remove')});if($buttons.Count){Confirm $buttons[0];Result $true @{extensionId=$ExtensionId;name=$extensionName;removed=$true};exit 0};$dialog=[System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($dialog)}}}}
  $names=@{reload=@($JReload,'Reload');errors=@($JErrors,'Errors',$JWarnings,'Warnings');remove=@($JRemove,'Remove')}[$Operation];for($i=$start+1;$i -lt $siblings.Count;$i++){ $e=$siblings[$i];if($e.Current.Name -match '^ID: [a-p]{32}$'){break};if($names -contains $e.Current.Name -and $e.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button){$e.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke();$n=$e.Current.Name
    if($Operation -eq 'errors'){
      # Each entry is a button or text named after its severity and message; wait until the view has rendered them.
      $items=@();for($wait=0;$wait -lt 25 -and -not $items.Count;$wait++){Start-Sleep -Milliseconds 200;foreach($x in(Desc $w)){$t=$x.Current.ControlType;$isText=$t -eq [System.Windows.Automation.ControlType]::Text;if(($isText -or $t -eq [System.Windows.Automation.ControlType]::Button) -and (ErrorEntry $isText $x.Current.Name $extensionName)){$items+=$x.Current.Name}}}
      if(-not $items.Count){throw 'The Errors view did not show any error text'}
      Result $true @{extensionId=$ExtensionId;control=$Operation;errors=@($items|Select-Object -Unique);hasErrorsView=$true};exit 0}
    if($Operation -eq 'remove'){$confirm=$null;for($wait=0;$wait -lt 15 -and -not $confirm;$wait++){Start-Sleep -Milliseconds 200;foreach($x in(Desc $w)){if($extensionName -and $x.Current.Name -like "*$extensionName*" -and $x.Current.Name -match '(削除|Remove)'){$confirm=$x;break}}};if(-not$confirm){throw 'Remove confirmation for target extension not found'};for($d=0;$d -lt 4 -and $confirm;$d++){foreach($x in(Desc $confirm)){if($x.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and ($x.Current.Name -eq $JRemove -or $x.Current.Name -eq 'Remove')){Confirm $x;Result $true @{extensionId=$ExtensionId;name=$extensionName;removed=$true};exit 0}};$confirm=[System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($confirm)};throw 'Remove confirmation button not found'}
    Result $true @{extensionId=$ExtensionId;control=$Operation};exit 0
  }}
  # Chrome shows the Errors (or, with warnings only, Warnings) control only when there is something to list, as on macOS.
  if($Operation -eq 'errors'){Result $true @{extensionId=$ExtensionId;control=$Operation;errors=@();hasErrorsView=$false};exit 0}
  throw "Control not found for $Operation"
}catch{Result $false $null $_.Exception.Message;exit 1}
