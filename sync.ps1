$ErrorActionPreference = 'Stop'
$src = 'D:\AI\OH-Workspace\projects\openhanako\apps\voice-input'
$dst = Join-Path $PSScriptRoot 'work\apps\voice-input'

foreach ($dir in @('assets', 'installer', 'provider-plugin', 'service', 'ui', 'voice')) {
  $from = Join-Path $src $dir
  $to = Join-Path $dst $dir
  if (Test-Path -LiteralPath $to) { Remove-Item -LiteralPath $to -Recurse -Force }
  Copy-Item -LiteralPath $from -Destination $to -Recurse -Force
}
foreach ($file in @('index.js', 'manifest.json', 'README.md')) {
  Copy-Item -LiteralPath (Join-Path $src $file) -Destination (Join-Path $dst $file) -Force
}

Push-Location $PSScriptRoot
git add -A
$msgFile = Join-Path $env:TEMP 'voice-input-commit-msg2.txt'
[System.IO.File]::WriteAllText($msgFile, 'chore(voice-input): sync 0.5.1 and clean up dead code', [System.Text.UTF8Encoding]::new($false))
git -c user.name='hayou2002' -c user.email='hayou2002@users.noreply.github.com' commit -F $msgFile
git push origin main
git log --oneline -2
Pop-Location
