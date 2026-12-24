import { computerUseDisplayGuardScript } from './computerUseDisplays.js';
import { computerUseAccessibilityScript } from './computerUseAccessibility.js';

// One read-only worker per wait. Only the final observation can publish a
// screenshot or issue a state token. Never embed an action in this loop.
export function waitProbeScript(windowTypes: string, listTypes: string, visualCapture: string) {
  return String.raw`
${windowTypes}
${listTypes}
$waitHwnd = [IntPtr]([Int64]$script:CARDBUSH_WINDOW_HWND)
$waitPid = [uint32]$script:CARDBUSH_EXPECTED_WINDOW_PID
$kind = $script:CARDBUSH_WAIT_KIND
function Read-CardBushProbe {
  $h = $waitHwnd
  if (-not [CardBushWindowCapture]::IsWindow($h)) { return @{closed=$true} }
  $currentPid = [CardBushWindowCapture]::WindowProcessId($h)
  if ($currentPid -eq 0 -and -not [CardBushWindowCapture]::IsWindow($h)) { return @{closed=$true} }
  if ($waitPid -eq 0 -or $currentPid -ne $waitPid) {
    throw 'The target window identity changed after observation. Observe the exact window again.'
  }
  [CardBushComputerUseTargets]::AssertWindow($h)
  ${computerUseDisplayGuardScript}
  $result = @{hwnd=$h.ToInt64(); pid=$waitPid}
  if ($kind -eq 'owned_popup') {
    $fg = [CardBushWindowCapture]::GetForegroundWindow()
    if ($fg -ne $h -and [CardBushWindowCapture]::WindowProcessId($fg) -eq $waitPid -and [CardBushWindowCapture]::IsOwnedBy($fg,$h)) {
      [CardBushComputerUseTargets]::AssertWindow($fg)
      $result.matched_hwnd=$fg.ToInt64()
    }
  } elseif ($kind -eq 'window') {
    foreach ($item in [CardBushWindowList]::Read()) {
      if ($item.process_id -ne $waitPid -or $item.title.IndexOf($script:CARDBUSH_WAIT_TITLE,[StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
      [CardBushComputerUseTargets]::AssertWindow([IntPtr]$item.hwnd)
      if ($result.matched_hwnd) { $result.matched_hwnd=$null; break }
      $result.matched_hwnd=$item.hwnd
    }
  } elseif ($kind -eq 'element') {
    $rect = New-Object CardBushWindowCapture+RECT
    if (-not [CardBushWindowCapture]::GetWindowRect($h,[ref]$rect)) { throw 'Unable to read target window bounds.' }
    ${computerUseAccessibilityScript}
    $result.available=$accessibilityAvailable
    $result.incomplete=$scanTruncated
    $result.count=$matchedElements
    if ($matchedElements -eq 1 -and $elements.Count -eq 1) {
      $e=$elements[0]
      $result.visible=-not $e.offscreen
      $result.enabled=$e.enabled
      $result.state=$e.state
      if (-not $e.password -and $script:CARDBUSH_WAIT_VALUE -eq '1') { $result.value=$e.value }
    }
  } elseif ($kind -eq 'visual_changed' -or $kind -eq 'visual_stable') {
    $shot = (& {
      ${visualCapture}
    }) | ConvertFrom-Json
    $result.fingerprint=$shot.visual_fingerprint
    $result.verified=$shot.visual_evidence_verified -and $shot.capture_consistent
    $result.width=$shot.bounds.width
    $result.height=$shot.bounds.height
  }
  if ([CardBushWindowCapture]::WindowProcessId($h) -ne $waitPid) {
    if (-not [CardBushWindowCapture]::IsWindow($h)) { return @{closed=$true} }
    throw 'The target window identity changed during capture. Observe again.'
  }
  return $result
}
do {
  try { $sample = Read-CardBushProbe }
  catch {
    # A dialog can disappear between the existence check and DPI validation.
    if ($kind -ne 'window_closed' -or [CardBushWindowCapture]::IsWindow($waitHwnd)) { throw }
    $sample = @{closed=$true}
  }
  [Console]::Out.WriteLine('CARDBUSH_WAIT_SAMPLE:' + ($sample | ConvertTo-Json -Depth 4 -Compress))
  [Console]::Out.Flush()
} while ([Console]::In.ReadLine() -eq 'again')`;
}
