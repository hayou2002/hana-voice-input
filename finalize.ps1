$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
git rm --cached sync.ps1 | Out-Null
git add -A
$msgFile = Join-Path $env:TEMP 'voice-input-commit-msg3.txt'
[System.IO.File]::WriteAllText($msgFile, 'chore: drop local helper script', [System.Text.UTF8Encoding]::new($false))
git -c user.name='hayou2002' -c user.email='hayou2002@users.noreply.github.com' commit -F $msgFile
git push origin main
git status --short
git log --oneline -3
Pop-Location
