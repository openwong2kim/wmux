# Writes every process start and exit to <Out>\timeline.jsonl, and with -Film a
# screenshot of the desktop every few seconds, until the file <Stop> exists.
param(
  [Parameter(Mandatory)][string]$Out,
  [Parameter(Mandatory)][string]$Stop,
  [int]$FilmEverySeconds = 0
)
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing

function Save-Desktop([string]$Path) {
  $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bitmap = New-Object System.Drawing.Bitmap $screen.Width, $screen.Height
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.CopyFromScreen($screen.Left, $screen.Top, 0, 0, $bitmap.Size)
  $bitmap.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
  $graphics.Dispose()
  $bitmap.Dispose()
}

function Get-Millis([datetime]$Time) { ([DateTimeOffset]$Time).ToUnixTimeMilliseconds() }

$log = [System.IO.StreamWriter]::new((Join-Path $Out 'timeline.jsonl'), $true)
$log.AutoFlush = $true
$seen = @{}
$first = $true
$nextShot = [datetime]::UtcNow
$shots = 0
while (-not (Test-Path -LiteralPath $Stop)) {
  $now = Get-Millis ([datetime]::UtcNow)
  $live = @{}
  foreach ($p in (Get-CimInstance Win32_Process)) {
    $created = if ($p.CreationDate) { Get-Millis $p.CreationDate } else { 0 }
    $key = "$($p.ProcessId)@$created"
    $live[$key] = $true
    if ($seen.ContainsKey($key)) { continue }
    $row = [ordered]@{ t = $now; ev = $(if ($first) { 'present' } else { 'start' }); pid = $p.ProcessId; ppid = $p.ParentProcessId; created = $created; name = $p.Name; exe = $p.ExecutablePath; cmd = $p.CommandLine }
    $seen[$key] = $row
    $log.WriteLine(($row | ConvertTo-Json -Compress))
  }
  if ($live.Count -gt 0) {
    foreach ($key in @($seen.Keys)) {
      if ($live.ContainsKey($key)) { continue }
      $row = $seen[$key]
      $row.t = $now
      $row.ev = 'exit'
      $log.WriteLine(($row | ConvertTo-Json -Compress))
      $seen.Remove($key)
    }
    $first = $false
  }
  if ($FilmEverySeconds -gt 0 -and [datetime]::UtcNow -ge $nextShot) {
    Save-Desktop (Join-Path $Out ('film-{0:d3}-{1}.png' -f $shots, (Get-Date -Format 'HHmmss')))
    $shots++
    $nextShot = [datetime]::UtcNow.AddSeconds($FilmEverySeconds)
  }
  Start-Sleep -Milliseconds 500
}
$log.Dispose()
