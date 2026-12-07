$ErrorActionPreference='Stop'
$root=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$source=[IO.Path]::GetFullPath((Join-Path $root 'data'))
$destination=[IO.Path]::GetFullPath((Join-Path $root ('backups\local-'+(Get-Date -Format 'yyyyMMdd-HHmmss'))))
if (-not $source.StartsWith($root+[IO.Path]::DirectorySeparatorChar) -or -not $destination.StartsWith((Join-Path $root 'backups')+[IO.Path]::DirectorySeparatorChar)) {throw 'Path boundary check failed'}
if (-not (Test-Path -LiteralPath $source)) {throw 'No local data found'}
$answer=Read-Host 'Stop the local web server first. Type STOPPED to confirm'
if($answer -ne 'STOPPED'){throw 'Backup cancelled'}
New-Item -ItemType Directory -Path $destination | Out-Null
Copy-Item -LiteralPath $source -Destination (Join-Path $destination 'data') -Recurse
Write-Host "Offline backup created: $destination"
Write-Host 'Contains private media, password hashes and sessions. Encrypt and restrict access; do not share.'
