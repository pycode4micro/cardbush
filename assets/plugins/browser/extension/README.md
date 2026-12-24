# CardBush Browser Use

[English](README.md) · [简体中文](README.zh-CN.md)

This Manifest V3 extension connects Chrome and Microsoft Edge profiles on Windows 10 / 11 to
the CardBush Broker through authenticated loopback WebSockets (Chromium 116+ APIs).
The default local App and CLI profile share one broker and one set of browser
connections. A surviving client takes over when the owning process exits. It never
replays an interrupted browser command or starts a replacement browser profile.

Development installation:

1. Run CardBush App or the local CLI on Windows 10 / 11 and install/enable Browser Use.
2. Open `chrome://extensions` or `edge://extensions` in that browser, enable Developer mode, and choose **Load unpacked**.
3. Select this directory and approve the first connection once in the CardBush-styled
   extension window. No system dialog or pairing code is needed. This connection consent includes all websites; tool permissions still apply. Start a browser task in CardBush. New tabs are
   placed in a cyan group named for that CardBush session. The connector only
   lists and controls tabs in that session's groups.
4. To use an existing personal tab, open the extension popup and explicitly
   copy it into the active CardBush group. The original tab remains untouched.

Agent-created tabs open in the background by default. Selecting an automation target
does not activate the user's visible tab. Foreground creation or focusing requires
an explicit request (`background: false` or `bringToFront: true`).

Version 1.2.4 recovers when a saved loopback port is occupied or denied by Windows. The app tries the saved endpoint, then a bounded set of 32 spread-out ports below the default Windows dynamic client range. The extension tries its saved endpoint first, then discovers the same paired broker in that set with up to four concurrent, deadline-limited handshakes. It saves a replacement endpoint only after mutual authentication; existing pairing, session routing and site permissions remain unchanged. Discovery failure uses the existing reconnect backoff, and disabling cancels pending discovery.

Reload the existing extension after upgrading; do not uninstall it, which deletes its saved state. Version 1.4 discovers the enabled local connector and requests consent once in a CardBush-styled extension window. No Windows system dialog is opened. No `nativeMessaging` permission or registry registration is required. An already saved pairing continues to use the authenticated WebSocket transport without another dialog.
`list_browsers` and `select_browser` expose the connected profiles to the agent. The configured default applies only to unbound sessions; existing bindings survive a broker restart. Switching explicitly releases the old session scope first. A failed release or disconnect never falls through to another browser. Browser and profile labels describe the target; the pairing credential and exact Origin authenticate it.

Version 1.5.2 includes website access in connection consent. Existing paired
connections keep working after an extension reload; legacy per-site settings are
no longer admission gates. There are no once-only or per-site grant buttons.
Personal tabs still require an explicit **Copy this page to the conversation
group** action. Tools cannot list or control another conversation's tabs.
Disabling stops the connection; removing it in CardBush revokes its credentials.

Turn completion suspends the debugger and collapses background groups without
revoking the connection. Recent task destinations stay in the popup for five
minutes; when more than one task is eligible, choose the target conversation.
Group identities remain browser-session state and cannot import unrelated tabs
after a browser restart.

The integrated browser restores an empty conversation scope automatically after
a host restart. Listing and creating pages need no new @ reference. Old page and
element identities remain invalid: take a fresh list/snapshot, and only ask the
user to identify a page when the task specifically needs that existing page.

Visual verification uses `take_screenshot`, `resize_page`, and `export_image`.
An accidental viewport narrower than 320 CSS pixels (or shorter than 180) is
repaired before capture; explicitly requested sizes are preserved. `fullPage`
uses document bounds, while `selector` captures a chart or other element.
Viewport emulation is cleared when the debugger is released or suspended.
`export_image` exports canvas pixels or captures SVG/HTML elements. Explicit
image values from `evaluate_script` are also attached automatically, including
JSON-stringified `{url: dataURL}` results. Use `resultType: "json"` only when
literal JSON is required. No browser download is needed for visual inspection.
Original images are saved under CardBush's browser-connector artifact directory,
isolated per session; the runtime separately prepares bounded vision copies.

Version 1.0.2 adds the Chrome `downloads` permission. Reload an unpacked extension
after updating these files. `download_file` creates a task in
`Downloads/CardBush/<task-id>/` with `saveAs: false`; `download_status` follows
that task and `cancel_download` cancels it. Repeated requests reuse the task,
including while Chrome has not acknowledged the start. Only Chrome's `complete`
state promotes a file into the task's artifact directory. Pending `.tmp` files
are never returned as finished artifacts. Browser interruptions and cancellations
do not trigger automatic retries. Task ownership and request keys survive worker
restarts in `chrome.storage.session`; unrelated downloads are not tracked.

Version 1.6.0 supports explicit JavaScript dialog handling and page-initiated
downloads without additional extension permissions. Reload the unpacked extension
after updating. A single click with `expect: "download"` observes the next download
from that managed tab for 10 seconds, then tracks its progress while attached.
Use `download_status` with `download.taskId`. Completion confirms browser transfer
only. The extension never guesses a file path from global download history and
cannot cancel this kind of task. `expect: "new_page"` reports only new managed
tabs with the clicked tab as their opener. Neither operation changes selection.

Production releases should publish reviewed extensions through the Chrome Web Store / Edge Add-ons.
After the first store upload, copy the store public key into `manifest.json`
and verify that its derived id matches `browserConnectorExtensionId`; if the
store id differs, update that constant and the exact WebSocket Origin check
before shipping the desktop installer. Set
`CARDBUSH_CHROME_CONNECTOR_STORE_URL` to the final listing URL so CardBush opens
the reviewed install page instead of the unpacked-extension directory.

Installing/enabling the plugin starts the local connector. A fresh extension
attempts automatic connection; an explicit disable remains disabled. Only the
enabled local broker can offer enrollment, and it rechecks that policy before
committing a credential. The listener checks loopback, Host and exact extension
Origin; a bounded ECDH handshake binds the offer and acceptance to this request.
The browser-owned CardBush window is the single user confirmation. The worker
checks its extension ID, exact page, tab, request token and expiry before accepting
an answer. A connection offer or fabricated approval never skips this window.
Origin alone does not authenticate a native process; initial trust still depends
on the user's explicit confirmation, followed by pinned mutual authentication.
No browser data or control is available before confirmation.
Rejected identities remain rejected across restarts until an explicit new request;
one dialog is allowed at a time and a persisted cooldown limits repeated requests.
Cancelling or disconnecting aborts the dialog. Pairing protocol v2 replaces the
two-dialog enrollment flow; upgrade the App/CLI and reload the extension together
for new requests. Existing CB2 pairings continue to reconnect without new consent.
Remote workers retain manual pairing
and never open a dialog on the server or inherit the desktop's connection.
For manual connection or remote Agent pairing, run `/browser pair chrome` or
`/browser pair edge` in a local CLI running on the intended worker machine, keep that CLI
open and paste the code directly into the intended browser extension. Desktop
settings can also generate a code for manual local pairing. Codes must not be
sent to the model; `/browser status` checks connection health without creating one.
The extension preserves its profile identity and automatic reconnection,
including after a browser restart. Five minutes limits accepting a new pairing
code, not the lifetime of an established pairing. After three fast attempts,
saved connections continue authenticated recovery on a one-shot 30-second alarm,
including after worker/browser restarts or an upgrade from the old paused state.
This never starts enrollment or opens another consent window. New enrollment
still stops after three failures; opening the popup does not reset that limit.
Connect explicitly retries the current target, including a pending local
enrollment, without falling back to the old pairing. No browser action is replayed.
Temporary disconnects do not require a new pairing code or another approval.
Version 1.5 separates socket opening (7 seconds), server identity verification
(3 seconds), and authorization confirmation (3 seconds), with phase-specific
diagnostics that contain no credentials. The watchdog covers the entire budget.
Automatic recovery tries the saved address first; after a failure it may discover
the same broker, at most once per five minutes across worker restarts. Discovery
keeps its four-probe concurrency limit. A changed port during the cooldown can
therefore take up to five minutes to find; explicit Retry bypasses that cooldown.
One-shot alarm deadlines survive worker restarts, are clamped after clock changes,
and are rearmed during a long handshake. The main popup action retries the saved
connection; replacing a pairing is inside collapsed advanced settings.
`npm run test:browser-reconnect-native` uses real Chrome and the full desktop
process with isolated profiles. Add `-- --edge` for Edge. It covers normal exit,
abrupt process termination, long outages, repeated restarts and a simulated OS
resume notification, without reauthorizing. Physical suspend/resume still needs
hardware testing. Chromium's delay calculation is defined in
[websocket_throttler.cc](https://chromium.googlesource.com/chromium/src/+/main/services/network/websocket_throttler.cc).
Debugger release does not wait for a stalled renderer command, so disconnect
cleanup cannot prevent reconnection or an explicitly requested consent window.

Desktop disable stops the listener and active control while retaining pairings
and session bindings. Re-enabling the desktop connector allows automatic
reconnection. Explicit extension disable stays off across browser/worker restarts
until Connect is clicked, retaining its pairing. Removing a connection revokes
only that credential; removing connector configuration revokes all pairings. The shared local broker
retains invalid route bindings so old sessions cannot silently adopt another browser;
legacy isolated connectors clear their routes file. Ordinary app exit preserves enabled intent and pairing data.

Per-site and all-site grants survive ordinary app/browser restarts and temporary
disable; use Revoke access in the extension to clear them. This consent only
applies to managed session groups. It never authorizes personal tabs implicitly.
One-time grants and tab/group IDs remain browser-session state; a browser restart
does not adopt restored personal tabs based on their title or numeric ID.
Each extension profile keeps one stable identity and a private ECDH key in its
own extension storage. Re-pairing exchanges a new transport credential in place:
the previous secret and its live sockets stop working after the new credential
is saved. Session bindings, the default browser and other profiles stay intact.
Manual codes are single-use enrollment tickets; remote brokers require a valid
ticket and do not allow automatic enrollment. The stable profile key proves
ownership; a browser name, connection ID or ticket alone cannot replace another
profile. Revocation/denial is current state for that identity, not a new identity
on every attempt. Explicit consent can restore the same profile; background
retries cannot undo revocation. Interrupted confirmations retain provisional
material so an accepted credential can be recovered without another prompt.
Reload the extension after upgrading. Existing CB2 connections retain their IDs
and register the stable profile key on an authenticated reconnect. Historical
entries with no verifiable profile relationship are never merged by name.
See [implementation and license scope](../THIRD_PARTY_NOTICES.md).

MSIX connector configuration resides in the package's LocalState. Older
Native Messaging registrations require an ownership-checked migration; see
CardBush settings if a legacy registration warning appears.

The single extension-owned consent window is shared by local App and CLI enrollment.
An untrusted local service cannot authorize itself by claiming approval. Closing,
rejecting or timing out denies the request; no UAC or privilege elevation is involved.
MSIX keeps registry and filesystem
virtualization enabled and adds no `unvirtualizedResources` capability or execution
alias. Connection consent includes all websites; Runtime tool permissions and tab isolation remain enforced.
