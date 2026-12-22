# Nightly backup of Thuso's data (.data: the workspace, agents, leads, students,
# gradebooks, settings and the sign-in key). Keeps the last 7 copies.
# Not the spoken audio of the videos (.data\media): Thuso makes it again when
# a video is opened, and 14 copies of it helped fill the disk in December 2026.
# On a nearly full disk it skips a night rather than fill it.
# Scheduled daily at 02:00 by install.ps1. Copy the backups folder off the
# VPS from time to time (OneDrive, Google Drive or another server).

param(
  [string]$AppDir = (Resolve-Path "$PSScriptRoot\..\..").Path,
  [string]$BackupDir = (Join-Path (Resolve-Path "$PSScriptRoot\..\..").Path 'backups'),
  [int]$Keep = 7
)

$data = Join-Path $AppDir '.data'
if (-not (Test-Path $data)) { Write-Output 'No .data folder yet: nothing to back up.'; exit 0 }
New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
$free = (Get-PSDrive ((Split-Path $BackupDir -Qualifier).TrimEnd(':'))).Free
if ($free -lt 5GB) { Write-Output ("Skipped: only {0:N1} GB free on the disk. Run deploy\windows\free-space.ps1 -Apply." -f ($free / 1GB)); exit 1 }
$zip = Join-Path $BackupDir ("thuso-data-{0}.zip" -f (Get-Date -Format 'yyyy-MM-dd_HHmm'))
$parts = @(Get-ChildItem -LiteralPath $data -Force | Where-Object { $_.Name -ne 'media' } | ForEach-Object { $_.FullName })
Compress-Archive -LiteralPath $parts -DestinationPath $zip -CompressionLevel Optimal -Force
Write-Output "Backed up to $zip"

Get-ChildItem $BackupDir -Filter 'thuso-data-*.zip' | Sort-Object LastWriteTime -Descending | Select-Object -Skip $Keep | Remove-Item -Force
