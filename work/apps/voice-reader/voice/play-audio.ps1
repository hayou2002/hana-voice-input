param(
  [Parameter(Mandatory = $true)]
  [string]$Path
)

$ErrorActionPreference = "Stop"
$player = $null
try {
  $player = New-Object -ComObject WMPlayer.OCX
  $player.settings.autoStart = $false
  $player.URL = $Path
  $player.controls.play()
  $deadline = (Get-Date).AddMinutes(10)
  while ((Get-Date) -lt $deadline) {
    $state = [int]$player.playState
    if ($state -eq 1 -or $state -eq 8) { break }
    Start-Sleep -Milliseconds 160
  }
} finally {
  if ($null -ne $player) {
    try { $player.controls.stop() } catch {}
    try { $player.close() } catch {}
    try { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($player) | Out-Null } catch {}
  }
}
