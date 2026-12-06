# Win11's Open With window is an immersive foreground window. Its hidden Win32
# broker can appear in desktop enumeration even when the actual dialog is closed.
param([Parameter(Mandatory)][string]$TestExtension, [Parameter(Mandatory)][long]$Owner)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PickerForeground {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
$testWindow = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]::new($Owner))
# Focus an accessible control in our fixture before launching the Shell broker,
# just as the real command starts in the foreground window's context menu.
$buttonType = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
$button = $testWindow.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $buttonType)
if (!$button) { throw 'The interactive test window is not ready.' }
$button.SetFocus()
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()
$elapsed = [Diagnostics.Stopwatch]::StartNew()
$last = 'no foreground window'
do {
  Start-Sleep -Milliseconds 100
  $handle = [PickerForeground]::GetForegroundWindow()
  if ($handle -eq [IntPtr]::Zero) { continue }
  try {
    $window = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
    $focus = [System.Windows.Automation.AutomationElement]::FocusedElement
    $last = "foreground class=$($window.Current.ClassName), focus class=$($focus.Current.ClassName), marker=$($focus.Current.Name -like ('*' + $TestExtension + '*')), offscreen=$($window.Current.IsOffscreen)"
    if (!$focus -or $focus.Current.ProcessId -ne $window.Current.ProcessId -or
        !$focus.Current.Name.Contains($TestExtension) -or $window.Current.IsOffscreen -or
        $window.Current.BoundingRectangle.IsEmpty) { continue }
    if ((Get-Process -Id $window.Current.ProcessId).ProcessName -ne 'OpenWith') { continue }
    $window.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern).Close()
    exit 0
  } catch [System.Windows.Automation.ElementNotAvailableException] { continue }
} while ($elapsed.Elapsed.TotalSeconds -lt 10)
throw "The Windows Open With dialog for the isolated test file was not visible ($last)."
