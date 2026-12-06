$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CardBushOpenWith {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct OPENASINFO {
    public string file;
    public string className;
    public uint flags;
  }

  [DllImport("shell32.dll", ExactSpelling = true)]
  public static extern int SHOpenWithDialog(IntPtr owner, ref OPENASINFO info);
}
'@
$info = New-Object CardBushOpenWith+OPENASINFO
$info.file = [string]$request.path
$info.flags = 4 # OAIF_EXEC opens the file with the app the user selects.
$result = [CardBushOpenWith]::SHOpenWithDialog([IntPtr]::new([long]$request.owner), [ref]$info)
[Console]::Out.Write($result.ToString([Globalization.CultureInfo]::InvariantCulture))
