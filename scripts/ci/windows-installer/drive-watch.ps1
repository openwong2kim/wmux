# For the "drive-watch" case: ReadDirectoryChangesW itself, once, on a folder,
# while HEAD in it is replaced after 2 s, with the number of the error Windows gives.
param([string]$Watched, [string]$Changed, [uint32]$Size = 4096, [uint32]$Filter = 0x17F)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.IO; using System.Runtime.InteropServices; using System.Threading; using Microsoft.Win32.SafeHandles;
public static class Watch {
  [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint create, uint flags, IntPtr template);
  [DllImport("kernel32", SetLastError = true)] static extern bool ReadDirectoryChangesW(SafeFileHandle h, byte[] buffer, uint size, bool below, uint filter, out uint got, IntPtr overlapped, IntPtr done);
  static Timer timer;
  public static string Once(string watched, string changed, uint size, uint filter) {
    using (var h = CreateFileW(watched, 1, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
      if (h.IsInvalid) return "cannot open it, error " + Marshal.GetLastWin32Error();
      timer = new Timer(_ => { try { File.WriteAllText(Path.Combine(changed, "HEAD.lock"), "ref: refs/heads/raw\n"); File.Delete(Path.Combine(changed, "HEAD")); File.Move(Path.Combine(changed, "HEAD.lock"), Path.Combine(changed, "HEAD")); } catch (Exception e) { Console.WriteLine("could not change it: " + e.Message); } }, null, 2000, Timeout.Infinite);
      var buffer = new byte[size]; uint got; var t = DateTime.UtcNow;
      bool ok = ReadDirectoryChangesW(h, buffer, size, false, filter, out got, IntPtr.Zero, IntPtr.Zero);
      int err = ok ? 0 : Marshal.GetLastWin32Error();
      return String.Format("{0} after {1:0} ms, error {2}, {3} bytes", ok ? "came back" : "FAILED", (DateTime.UtcNow - t).TotalMilliseconds, err, got);
    }
  }
}
'@
[Watch]::Once($Watched, $Changed, $Size, $Filter)
