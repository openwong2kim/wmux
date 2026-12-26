# Opens the running app's tray menu and clicks one item with the mouse, as a
# person does. The icon is looked for in the taskbar's notification area, the
# hidden icons included. Where it cannot be found there, the app is brought to
# the front with a click on its title bar (it opens the menu only then) and the
# right click is delivered as the message the taskbar would send to the icon's
# owner; from there on it is the app's own menu either way.
# Prints one JSON line: { ok, way, items, note }.
param(
  [Parameter(Mandatory)][int]$AppPid,
  [Parameter(Mandatory)][string]$Item,
  [string]$Shot = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class Win {
  delegate bool EnumProc(IntPtr hwnd, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
  // Every top-level window of a process: "handle|class|visible|left,top,right,bottom".
  public static string[] Windows(uint pid) {
    var found = new List<string>();
    EnumWindows((hwnd, l) => {
      uint owner; GetWindowThreadProcessId(hwnd, out owner);
      if (owner != pid) return true;
      var name = new StringBuilder(256); GetClassNameW(hwnd, name, 256);
      Rect r; GetWindowRect(hwnd, out r);
      found.Add(hwnd + "|" + name + "|" + IsWindowVisible(hwnd) + "|" + r.Left + "," + r.Top + "," + r.Right + "," + r.Bottom);
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }
  public static void Click(int x, int y, bool right) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(250);
    mouse_event(right ? 0x0008u : 0x0002u, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(60);
    mouse_event(right ? 0x0010u : 0x0004u, 0, 0, 0, UIntPtr.Zero);
  }
}
'@

$automation = [System.Windows.Automation.AutomationElement]
$descendants = [System.Windows.Automation.TreeScope]::Descendants
$children = [System.Windows.Automation.TreeScope]::Children
$notes = New-Object System.Collections.Generic.List[string]
$script:items = @()

function New-Condition($Property, $Value) { New-Object System.Windows.Automation.PropertyCondition $Property, $Value }

function Click-Element($Element, [bool]$Right) {
  $box = $Element.Current.BoundingRectangle
  [Win]::Click([int]($box.X + $box.Width / 2), [int]($box.Y + $box.Height / 2), $Right)
}

# The wanted item of a menu the app shows now, waited for a moment.
function Find-MenuItem {
  foreach ($try in 1..5) {
    Start-Sleep -Milliseconds 400
    $script:items = @()
    foreach ($window in $automation::RootElement.FindAll($children, (New-Condition $automation::ProcessIdProperty $AppPid))) {
      foreach ($element in $window.FindAll($descendants, (New-Condition $automation::ControlTypeProperty ([System.Windows.Automation.ControlType]::MenuItem)))) {
        $script:items += $element.Current.Name
        if ($element.Current.Name -eq $Item) { return $element }
      }
    }
  }
  return $null
}

function Find-TrayIcon {
  $icons = New-Condition $automation::AutomationIdProperty 'NotifyItemIcon'
  foreach ($bar in 'Shell_TrayWnd', 'TopLevelWindowForOverflowXamlIsland') {
    $window = $automation::RootElement.FindFirst($children, (New-Condition $automation::ClassNameProperty $bar))
    if (-not $window) { continue }
    $all = $window.FindAll($descendants, $icons)
    $notes.Add("$bar icons: $(($all | ForEach-Object { $_.Current.Name }) -join ', ')")
    foreach ($icon in $all) { if ($icon.Current.Name -match '^\s*(\[\d+\+?\] )?wmux') { return $icon } }
  }
  return $null
}

$hit = $null
$way = ''
try {
  $icon = Find-TrayIcon
  if (-not $icon) {
    $bar = $automation::RootElement.FindFirst($children, (New-Condition $automation::ClassNameProperty 'Shell_TrayWnd'))
    $more = $bar.FindAll($descendants, [System.Windows.Automation.Condition]::TrueCondition) | Where-Object { $_.Current.Name -match 'hidden icons' } | Select-Object -First 1
    if ($more) { Click-Element $more $false; Start-Sleep -Milliseconds 1200; $icon = Find-TrayIcon } else { $notes.Add('no hidden-icons button') }
  }
  if ($icon) {
    Click-Element $icon $true
    $hit = Find-MenuItem
    if ($hit) { $way = 'icon' } else { $notes.Add('the icon was right-clicked, no menu item found') }
  }
} catch { $notes.Add("taskbar: $($_.Exception.Message)") }

if (-not $hit) {
  $main = [Win]::Windows($AppPid) | Where-Object { $_ -match '\|Chrome_WidgetWin_\d\|True\|' } | Select-Object -First 1
  if ($main) {
    $edge = ($main -split '\|')[3] -split ',' | ForEach-Object { [int]$_ }
    [Win]::Click([int](($edge[0] + $edge[2]) / 2), $edge[1] + 14, $false)
    Start-Sleep -Milliseconds 500
  }
  $owner = [Win]::Windows($AppPid) | Where-Object { $_ -match '\|Electron_NotifyIconHostWindow\|' } | Select-Object -First 1
  if ($owner) {
    $hwnd = [IntPtr][long]($owner -split '\|')[0]
    # WM_APP + 1 is the icon's callback message; the icon's id is a small number.
    foreach ($id in 1..6) {
      [void][Win]::PostMessageW($hwnd, 0x8001, [IntPtr]$id, [IntPtr]0x0204)
      $hit = Find-MenuItem
      if ($hit) { $way = "message, icon $id"; break }
    }
  } else { $notes.Add('the app has no tray icon window') }
}

if ($Shot) {
  $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bitmap = New-Object System.Drawing.Bitmap $screen.Width, $screen.Height
  [System.Drawing.Graphics]::FromImage($bitmap).CopyFromScreen($screen.Left, $screen.Top, 0, 0, $bitmap.Size)
  $bitmap.Save($Shot, [System.Drawing.Imaging.ImageFormat]::Png)
}
if ($hit) { Click-Element $hit $false } else { $notes.Add("windows: $([Win]::Windows($AppPid) -join ' ')") }
[pscustomobject]@{ ok = [bool]$hit; way = $way; items = @($script:items); note = $notes -join '; ' } | ConvertTo-Json -Compress
