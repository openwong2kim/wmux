# Opens the running app's tray menu and clicks one item, as a person does.
#
# The right click itself is delivered as the message the taskbar sends to the
# icon's owner (the icon may sit in the overflow area, which has no fixed
# place); from there on everything is the app's own menu, clicked with the mouse.
# Prints one JSON line: { ok, items, note }.
param(
  [Parameter(Mandatory)][int]$AppPid,
  [Parameter(Mandatory)][string]$Item,
  [string]$Shot = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class Win {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
}
'@

function Write-Result([bool]$Ok, [string[]]$Items, [string]$Note) {
  [pscustomobject]@{ ok = $Ok; items = @($Items); note = $Note } | ConvertTo-Json -Compress
}

$owner = [IntPtr]::Zero
$hwnd = [IntPtr]::Zero
do {
  $hwnd = [Win]::FindWindowExW([IntPtr]::Zero, $hwnd, 'Electron_NotifyIconHostWindow', $null)
  if ($hwnd -ne [IntPtr]::Zero) {
    $id = [uint32]0
    [void][Win]::GetWindowThreadProcessId($hwnd, [ref]$id)
    if ($id -eq $AppPid) { $owner = $hwnd }
  }
} while ($hwnd -ne [IntPtr]::Zero -and $owner -eq [IntPtr]::Zero)
if ($owner -eq [IntPtr]::Zero) { Write-Result $false @() "no tray icon window of process $AppPid"; exit 0 }

$byProcess = New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::ProcessIdProperty), $AppPid
$menuItems = New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::ControlTypeProperty), ([System.Windows.Automation.ControlType]::MenuItem)
$found = @()
$hit = $null
# WM_APP + 1 is the icon's callback message, 1 its id; WM_RBUTTONDOWN, then the
# other ways a right click arrives, in case this Electron listens for another.
foreach ($message in 0x0204, 0x0205, 0x007B) {
  [void][Win]::SetCursorPos(300, 300)
  [void][Win]::PostMessageW($owner, 0x8001, [IntPtr]1, [IntPtr]$message)
  foreach ($try in 1..8) {
    Start-Sleep -Milliseconds 500
    $found = @()
    foreach ($window in [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $byProcess)) {
      foreach ($element in $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $menuItems)) {
        $found += $element.Current.Name
        if ($element.Current.Name -eq $Item -and -not $element.Current.IsOffscreen) { $hit = $element }
      }
    }
    if ($hit) { break }
  }
  if ($hit) { break }
}
if ($Shot) {
  $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bitmap = New-Object System.Drawing.Bitmap $screen.Width, $screen.Height
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.CopyFromScreen($screen.Left, $screen.Top, 0, 0, $bitmap.Size)
  $bitmap.Save($Shot, [System.Drawing.Imaging.ImageFormat]::Png)
}
if (-not $hit) { Write-Result $false $found 'the menu item did not appear'; exit 0 }
$box = $hit.Current.BoundingRectangle
[void][Win]::SetCursorPos([int]($box.X + $box.Width / 2), [int]($box.Y + $box.Height / 2))
Start-Sleep -Milliseconds 300
[Win]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
[Win]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
Write-Result $true $found "clicked at $([int]$box.X),$([int]$box.Y)"
