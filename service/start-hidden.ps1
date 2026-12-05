$ErrorActionPreference = "SilentlyContinue"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) {
  $node = $env:HANA_NODE_RUNTIME
}
$script = Join-Path $root "standalone.mjs"
while ($true) {
  & $node $script
  Start-Sleep -Seconds 3
}
