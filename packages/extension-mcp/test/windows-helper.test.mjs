// The Windows helper's card and Errors view rules, run as shipped with stand-in UI elements (needs PowerShell 7).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const skip = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0 ? false : "PowerShell 7 is not installed";
const helper = resolve("helper/windows/kitetab-mcp-helper.ps1");

// Define only the helper's CardName, ErrorEntry and ConfirmTitle functions, then run the script.
function run(script) {
  const load = `$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$ast=[System.Management.Automation.Language.Parser]::ParseFile($env:KT_HELPER,[ref]$null,[ref]$null)
foreach($s in $ast.FindAll({$args[0] -is [System.Management.Automation.Language.AssignmentStatementAst] -and $args[0].Left.Extent.Text -match '^\\$J'},$true)){Invoke-Expression $s.Extent.Text}
foreach($f in $ast.FindAll({$args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -in 'CardName','ErrorEntry','ConfirmTitle'},$true)){Invoke-Expression $f.Extent.Text}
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
