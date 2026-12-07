param([Parameter(Mandatory=$true)][string]$BackupDirectory)
$ErrorActionPreference='Stop'
$root=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$allowed=[IO.Path]::GetFullPath((Join-Path $root 'backups'))+[IO.Path]::DirectorySeparatorChar
$backup=[IO.Path]::GetFullPath($BackupDirectory)
$target=[IO.Path]::GetFullPath((Join-Path $root 'data'))
if(-not $backup.StartsWith($allowed) -or -not $target.StartsWith($root+[IO.Path]::DirectorySeparatorChar)){throw 'Path boundary check failed'}
if(Test-Path -LiteralPath $target){throw 'Refusing to overwrite existing data. Stop the server and manually preserve/rename the current data directory first.'}
$source=Join-Path $backup 'data'
if(-not (Test-Path -LiteralPath (Join-Path $source 'postgres'))){throw 'Not a complete local backup'}
if((Read-Host 'Server must be stopped. Type RESTORE to confirm') -ne 'RESTORE'){throw 'Restore cancelled'}
Copy-Item -LiteralPath $source -Destination $target -Recurse
Write-Host 'Restored. Start the local server and verify accounts, projects, private media and task reconciliation.'
