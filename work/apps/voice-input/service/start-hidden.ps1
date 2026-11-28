$ErrorActionPreference = "SilentlyContinue"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) {
  $node = "C:\Users\Administrator\AppData\Local\pi-node\current\node-v22.23.4-win-x64\node.exe"
}
$script = Join-Path $root "standalone.mjs"
while ($true) {
  & $node $script
  Start-Sleep -Seconds 3
}
