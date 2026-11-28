param(
  [Parameter(Mandatory = $true)]
  [string]$QueueDir,
  [Parameter(Mandatory = $true)]
  [string]$DoneFile
)

$ErrorActionPreference = "Stop"
$player = $null
try {
  $player = New-Object -ComObject WMPlayer.OCX
  $player.settings.autoStart = $false
  $index = 1
  $deadline = (Get-Date).AddMinutes(10)
  while ((Get-Date) -lt $deadline) {
    $files = Get-ChildItem -Path $QueueDir -Filter ("{0:D4}.*" -f $index) | Sort-Object Name
    if ($files.Count -eq 0) {
      if (Test-Path -LiteralPath $DoneFile) { break }
      Start-Sleep -Milliseconds 120
      continue
    }

    $player.URL = $files[0].FullName
    $player.controls.play()
    while ((Get-Date) -lt $deadline) {
      $state = [int]$player.playState
      if ($state -eq 1 -or $state -eq 8) { break }
      Start-Sleep -Milliseconds 120
    }
    $index += 1
  }
} finally {
  if ($null -ne $player) {
    try { $player.controls.stop() } catch {}
    try { $player.close() } catch {}
    try { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($player) | Out-Null } catch {}
  }
}
