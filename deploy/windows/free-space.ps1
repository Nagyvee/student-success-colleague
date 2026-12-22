# Frees disk space on Thuso's VPS, safely.
#
#   powershell -ExecutionPolicy Bypass -File free-space.ps1          shows what it would remove, removes nothing
#   powershell -ExecutionPolicy Bypass -File free-space.ps1 -Apply   removes it, then lists the biggest folders
#
# Only what nothing needs, or what rebuilds itself when it is needed:
#   - Thuso's nightly backups, except the newest 3
#   - Thuso's own logs, and PostgreSQL's logs, older than 7 days
#   - spoken audio for videos not written in 14 days (made again when a video is opened)
#   - the build cache of Thuso's builds (only makes the next build faster)
#   - the npm download cache, temporary files, the Windows Update downloads, the Recycle Bin
# Never: Thuso's data (.data, apart from old audio), its live build, node_modules,
# the database itself, or anything of the other bots. Their sizes are listed at
# the end, so you can decide about them.
#
#   -NoScan    skip the list of biggest folders (it takes a few minutes)
#   -OnlyApp   only Thuso's own folder, not the machine's caches
#
# Plain ASCII on purpose: Windows PowerShell 5.1 reads a file without a BOM as ANSI.

param(
  [switch]$Apply,
  [switch]$NoScan,
  [switch]$OnlyApp,
  [string]$AppDir = 'C:\Users\Administrator\Documents\student-success-colleague'
)

$ErrorActionPreference = 'SilentlyContinue'
$now = Get-Date

function Measure-Folder([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return 0 }
  $sum = (Get-ChildItem -LiteralPath $path -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
  if ($sum) { [double]$sum } else { 0 }
}
function Format-Size([double]$b) { '{0,8:N2} GB' -f ($b / 1GB) }
function Get-FreeC { [double](Get-PSDrive C).Free }
function Find-Files([string]$path, [scriptblock]$where = { $true }) {
  if (-not (Test-Path -LiteralPath $path)) { return @() }
  @(Get-ChildItem -LiteralPath $path -Recurse -Force -File -ErrorAction SilentlyContinue | Where-Object $where)
}

$items = New-Object System.Collections.Generic.List[object]
function Add-Candidate([string]$what, [object[]]$files) {
  $files = @($files | Where-Object { $_ -and -not $_.PSIsContainer })
  $size = ($files | Measure-Object -Property Length -Sum).Sum
  if (-not $size) { $size = 0 }
  $items.Add([pscustomobject]@{ What = $what; Files = $files; Size = [double]$size })
}

$before = Get-FreeC
Write-Output ''
Write-Output ("Free space on C: {0}" -f (Format-Size $before).Trim())
Write-Output ''

# ---- What can go -------------------------------------------------------------
$backups = Join-Path $AppDir 'backups'
if (Test-Path $backups) {
  $old = @(Get-ChildItem $backups -Filter 'thuso-data-*.zip' | Sort-Object LastWriteTime -Descending | Select-Object -Skip 3)
  Add-Candidate "Thuso backups, except the newest 3 ($($old.Count) files)" $old
}
Add-Candidate 'Thuso logs older than 7 days' (Find-Files (Join-Path $AppDir 'logs') { $_.Extension -eq '.log' -and $_.LastWriteTime -lt $now.AddDays(-7) })
Add-Candidate 'Spoken audio for videos, not written in 14 days (made again when needed)' (Find-Files (Join-Path $AppDir '.data\media') { $_.Extension -eq '.mp3' -and $_.LastWriteTime -lt $now.AddDays(-14) })
foreach ($b in @('.next', '.next-a', '.next-b')) {
  Add-Candidate "Build cache in $b (only speeds up the next build)" (Find-Files (Join-Path $AppDir "$b\cache\webpack"))
}
if (-not $OnlyApp) {
  foreach ($pg in @(Get-ChildItem 'C:\Program Files\PostgreSQL' -Directory -ErrorAction SilentlyContinue)) {
    Add-Candidate "PostgreSQL $($pg.Name) logs older than 7 days" (Find-Files (Join-Path $pg.FullName 'data\log') { $_.LastWriteTime -lt $now.AddDays(-7) })
  }
  Add-Candidate 'npm download cache' (Find-Files (Join-Path $env:LOCALAPPDATA 'npm-cache'))
  Add-Candidate 'Temporary files older than 2 days' (@(Find-Files $env:TEMP { $_.LastWriteTime -lt $now.AddDays(-2) }) + @(Find-Files 'C:\Windows\Temp' { $_.LastWriteTime -lt $now.AddDays(-2) }))
  Add-Candidate 'Windows Update downloads (Windows fetches them again if needed)' (Find-Files 'C:\Windows\SoftwareDistribution\Download')
  Add-Candidate 'Recycle Bin' (Find-Files 'C:\$Recycle.Bin')
}

Write-Output 'Can be removed safely:'
foreach ($i in $items | Where-Object { $_.Size -gt 0 } | Sort-Object Size -Descending) { Write-Output ("  {0}  {1}" -f (Format-Size $i.Size), $i.What) }
$total = ($items | Measure-Object -Property Size -Sum).Sum
Write-Output ("  {0}  in all" -f (Format-Size $total))
Write-Output ''

# ---- Removing ----------------------------------------------------------------
if (-not $Apply) {
  Write-Output 'Nothing was removed. To remove what is listed under "Can be removed safely", run this again with -Apply.'
  Write-Output ''
} else {
  if (-not $OnlyApp) { Stop-Service wuauserv -Force -ErrorAction SilentlyContinue }
  foreach ($i in $items) {
    foreach ($f in $i.Files) { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction SilentlyContinue }
  }
  if (-not $OnlyApp) {
    Start-Service wuauserv -ErrorAction SilentlyContinue
    Clear-RecycleBin -DriveLetter C -Force -ErrorAction SilentlyContinue
  }
  $after = Get-FreeC
  Write-Output ("Done. Free space on C: {0} (was {1})." -f (Format-Size $after).Trim(), (Format-Size $before).Trim())
  Write-Output 'Thuso picks up by itself within a few minutes. If https://thuso.melsoft.org still does not open after 10 minutes, restart the server.'
  Write-Output ''
}

# ---- The biggest folders (nothing here is touched) ---------------------------
if (-not $NoScan) {
  Write-Output 'Measuring the biggest folders (a few minutes; nothing here is touched)...'
  $places = @()
  $places += @(Get-ChildItem 'C:\' -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -notin @('Windows', '$Recycle.Bin', 'System Volume Information', 'Recovery') })
  $places += @(Get-ChildItem 'C:\Users\Administrator' -Directory -Force -ErrorAction SilentlyContinue)
  $places += @(Get-ChildItem 'C:\Users\Administrator\Documents' -Directory -Force -ErrorAction SilentlyContinue)
  $places += @(Get-ChildItem 'C:\Users\Administrator\AppData\Local' -Directory -Force -ErrorAction SilentlyContinue)
  $places += @(Get-ChildItem $AppDir -Directory -Force -ErrorAction SilentlyContinue)
  $places += @(Get-ChildItem (Join-Path $AppDir '.data') -Directory -Force -ErrorAction SilentlyContinue)
  $sizes = foreach ($p in ($places | Sort-Object FullName -Unique)) { [pscustomobject]@{ Path = $p.FullName; Size = (Measure-Folder $p.FullName) } }
  Write-Output 'The biggest folders (send this list if space is still short):'
  foreach ($s in $sizes | Where-Object { $_.Size -gt 200MB } | Sort-Object Size -Descending | Select-Object -First 25) { Write-Output ("  {0}  {1}" -f (Format-Size $s.Size), $s.Path) }
  foreach ($f in @('C:\pagefile.sys', 'C:\hiberfil.sys')) { if (Test-Path $f) { Write-Output ("  {0}  {1} (Windows' own)" -f (Format-Size (Get-Item $f -Force).Length), $f) } }
}
