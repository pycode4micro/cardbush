# CardBush Runtime Client boundary

[English](README.md) · [简体中文](README.zh-CN.md)

This directory belongs to the CardBush product layer. It adapts structured
Runtime protocol values for React features without implementing Agent Runtime
semantics.

The shared `@cardbush/bush-protocol` package remains the source of truth.
`ProtocolRuntimeClient` injects its event and capability decoders into the
transport-neutral `RuntimeClient`; this directory does not duplicate protocol
schemas.

Allowed responsibilities:

- open a typed Runtime event stream through an injected transport;
- send typed commands through an injected transport;
- expose fixture transports for product and visual tests;
- forward cancellation to the host transport.

Forbidden responsibilities:

- infer state from assistant text or tool names;
- decide whether a Turn, Goal or Subagent is complete;
- retry model or tool requests;
- reorder, merge or fabricate Runtime events;
- access Runtime SQLite storage;
- implement permission rules or interpret native Tool result semantics.

`FixtureRuntimeTransport` deliberately accepts raw fixture values.
`createRuntimeFixtureClient` validates the complete fixture through the
Runtime-owned decoder before any feature receives it, so fixture UI work fails
at the same contract boundary as the live Runtime Host. `RuntimeTurnProjection`
then projects those validated facts into separate reasoning and assistant
segments and only applies a terminal phase from `turn_terminal`.

`ElectronRuntimeSession` binds the same product projection to
`window.cardbushDesktop.runtime`. It starts the event subscription before the
Turn command, keeps the stream attached during user cancellation so the
Runtime-owned stopped terminal can arrive, and never converts IPC failures into
model or network prose. React should subscribe to its `RuntimeTurnStore`; it
must not call preload IPC methods directly.

The Turn command and event subscription settle together. Command rejection gives
in-flight terminal frames a bounded 250 ms drain, then closes the subscription
and exposes the original error if no terminal arrived. Stream failure also
releases the local wait without requiring a pending command to finish. Neither
path fabricates a terminal fact or automatically retries Tool execution.

Tool and permission events are projected by stable call/permission identity.
Terminal Tool events carry invocation state only; the exact native return,
Runtime error, and Runtime-owned Workspace Changes are loaded from the execution
record. Rendered output is never inspected to manufacture lifecycle facts.
Permission answers are validated against `bush.runtime_permission_answer.v1`
before IPC. The allow UI remains gated until `permission_requested` publishes
the concrete capability IDs that the user is allowed to grant.

Provider credentials cross the typed IPC boundary only through
`runtime.upsert_provider_binding`. The Utility Process returns an opaque
`bindingId + revision`; only that reference enters a Model Request, checkpoint,
or event journal. Reconfiguring a binding creates a new immutable revision, so
an active Turn cannot silently switch provider configuration between rounds.
The revision is a deterministic one-way fingerprint of the exact configuration:
registering the same configuration after an app restart restores the same
checkpoint reference without persisting the credential in Runtime state.

Session history is exposed only through typed Runtime commands.
`ProtocolRuntimeClient.getSession`, `assembleSessionContext` and
`runSessionTurn` decode `bush.session_*` contracts; they do not read the Runtime
journal or assemble messages in the renderer. The Runtime owns append order,
explicit supersession, crash recovery and atomic Turn commit. The existing
product chat path is not switched by merely exposing these methods.

`GoalContinuationRunner` composes ordinary durable Session Turns. It uses the same
`goalContinuation` check as desktop and service chat. A completed turn with
an active, eligible Goal can append one internal continuation bound to that
goal and turn. Runtime validates the binding again at admission and owns all
metering and stop decisions.
