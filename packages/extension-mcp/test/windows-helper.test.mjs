// The Windows helper's card and Errors view rules, run as shipped with stand-in UI elements (needs PowerShell 7).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const skip = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0 ? false : "PowerShell 7 is not installed";
const helper = resolve("helper/windows/kitetab-mcp-helper.ps1");

// Define only the helper's CardName, ErrorEntry, ConfirmTitle and ConfirmButton functions, then run the script.
function run(script) {
  const load = `$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$ast=[System.Management.Automation.Language.Parser]::ParseFile($env:KT_HELPER,[ref]$null,[ref]$null)
foreach($s in $ast.FindAll({$args[0] -is [System.Management.Automation.Language.AssignmentStatementAst] -and $args[0].Left.Extent.Text -match '^\\$J'},$true)){Invoke-Expression $s.Extent.Text}
foreach($f in $ast.FindAll({$args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -in 'CardName','ErrorEntry','IsPreparedPage','PreparedWindow','ConfirmTitle','Dialogs','DialogId','ConfirmButton'},$true)){Invoke-Expression $f.Extent.Text}
`;
  const result = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(load + script, "utf16le").toString("base64")],
    { encoding: "utf8", env: { ...process.env, KT_HELPER: helper } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split(/\r?\n/);
}

test("the card name is its heading, whatever the version line says", { skip }, () => {
  assert.deepEqual(run(`
function el($type,$name){[pscustomobject]@{Current=[pscustomobject]@{LocalizedControlType=$type;Name=$name}}}
$id='a'*32
foreach($heading in '見出し','heading'){
  $siblings=@((el 'text' "ID: $('b'*32)"),(el $heading 'Fixture'),(el 'text' '1.2.0 beta'),(el 'text' '2.0'),(el 'text' "ID: $id"))
  CardName $siblings 4
}
"none=$($null -eq (CardName @((el $heading 'Other'),(el 'text' "ID: $('b'*32)"),(el 'text' '1.0'),(el 'text' "ID: $id")) 3))"
`), ["Fixture", "Fixture", "none=True"]);
});

test("the Errors view lists the entry buttons, whatever their message says", { skip }, () => {
  assert.deepEqual(run(`
$names=@('警告 Permission ''nosuchperm'' is unknown.','Warning Permission ''nosuchperm'' is unknown.','エラー boom','Error x',
  'エラー Uncaught Error: 履歴の消去に失敗しました','Error Failed to clear all tabs',
  'エラー','警告','Errors','Warnings','エラー項目を消去','すべてクリア','Clear all','Uncaught Error: x','Error Fixture')
foreach($name in $names){ if(ErrorEntry $name 'Error Fixture'){$name} }
`), ["警告 Permission 'nosuchperm' is unknown.", "Warning Permission 'nosuchperm' is unknown.", "エラー boom", "Error x",
    "エラー Uncaught Error: 履歴の消去に失敗しました", "Error Failed to clear all tabs"]);
});

test("the remove confirmation matches a bracketed extension name literally", { skip }, () => {
  assert.deepEqual(run(`
ConfirmTitle '「[Dev] Foo」を削除しますか？' '[Dev] Foo'
ConfirmTitle 'Remove "[Dev] Foo"?' '[Dev] Foo'
ConfirmTitle 'Remove "D Foo"?' '[Dev] Foo'
ConfirmTitle 'Remove "[Dev] Foo"?' ''
`), ["True", "True", "False", "False"]);
});

test("the remove confirmation button comes from the dialog window, never from the shared extensions list", { skip }, () => {
  assert.deepEqual(run(`
function Desc($r){$r.Kids}
function el($type,$name,$class='',$kids=@()){$e=[pscustomobject]@{Current=[pscustomobject]@{ControlType=[pscustomobject]@{ProgrammaticName="ControlType.$type"};Name=$name;ClassName=$class};Kids=$kids;Id=[guid]::NewGuid()};$e|Add-Member -PassThru ScriptMethod GetRuntimeId {$this.Id}}
$targets='Remove Background','Cookie Remover','広告削除ツール','Descr Tool'
$cards=@((el 'Text' 'Alpha Tool'),(el 'Button' 'Remove'),(el 'Button' '削除'))
foreach($t in $targets){$cards+=(el 'Text' $t),(el 'Text' "Remove ads with $t"),(el 'Button' 'Remove'),(el 'Button' '削除')}
$list=el 'Group' '' '' $cards
$page=@($list)+$cards
foreach($t in $targets){
  "list=$($null -eq (ConfirmButton (el 'Window' 'Extensions' '' $page) $t))"
  foreach($title in "Remove ""$t""?","「$($t)」を削除しますか？"){
    $button=el 'Button' 'Remove' 'MdTextButton'
    $dialog=el 'Window' $title 'RootView' @((el 'Text' $title),(el 'Button' 'Cancel'),$button)
    "dialog=$([object]::ReferenceEquals((ConfirmButton (el 'Window' 'Extensions' '' ($page+@($dialog))) $t),$button))"
  }
}
`), Array(4).fill(["list=True", "dialog=True", "dialog=True"]).flat());
});

test("only the window showing this request's prepared extensions page is chosen", { skip }, () => {
  assert.deepEqual(run(`
function Desc($r){$r.Kids}
function PageUrl($e){$e.Url}
function el($type,$url){[pscustomobject]@{Current=[pscustomobject]@{ControlType=[pscustomobject]@{ProgrammaticName="ControlType.$type"};ClassName=''};Url=$url}}
function win($name,$kid){[pscustomobject]@{Current=[pscustomobject]@{ClassName='Chrome_WidgetWin_1';Name=$name};Kids=@($kid)}}
$token='12345678-1234-4123-8123-123456789abc'
$other=win 'Extensions' (el 'Document' 'chrome://extensions/')
$web=win 'Extensions' (el 'Document' "https://example.com/?kitetab=$token")
foreach($kid in (el 'Document' "chrome://extensions/?kitetab=$token"),(el 'Edit' "extensions/?kitetab=$token")){
  $mine=win 'x' $kid
  [object]::ReferenceEquals((PreparedWindow @($other,$web,$mine) $token),$mine)
}
"none=$($null -eq (PreparedWindow @($other,$web) $token))"
try{PreparedWindow @($mine,$mine) $token}catch{'refused'}
`), ["True", "True", "none=True", "refused"]);
});

test("a dialog for a longer name, or one already open, is not confirmed", { skip }, () => {
  assert.deepEqual(run(`
function Desc($r){$r.Kids}
function el($type,$name,$class='',$kids=@()){$e=[pscustomobject]@{Current=[pscustomobject]@{ControlType=[pscustomobject]@{ProgrammaticName="ControlType.$type"};Name=$name;ClassName=$class};Kids=$kids;Id=[guid]::NewGuid()};$e|Add-Member -PassThru ScriptMethod GetRuntimeId {$this.Id}}
function dialog($title){el 'Window' $title 'RootView' @((el 'Button' 'Remove'))}
$pro=dialog 'Remove "Foo Pro"?'; $old=dialog 'Remove "Foo"?'; $new=dialog 'Remove "Foo"?'
$older=@(DialogId $pro),(DialogId $old)
"old=$($null -eq (ConfirmButton (el 'Window' 'x' '' @($pro,$old)) 'Foo' $older))"
[object]::ReferenceEquals((ConfirmButton (el 'Window' 'x' '' @($pro,$old,$new)) 'Foo' $older),$new.Kids[0])
ConfirmTitle 'Remove "foo"?' 'Foo'
`), ["old=True", "True", "False"]);
});
