# Current architecture

[English](ARCHITECTURE.en.md) · [简体中文](ARCHITECTURE.md)

This describes current source; installed packages can lag. Historical investigations do not replace these boundaries. See [service deployment](AGENT_SERVICES.en.md) and [release maintenance](CROSS_PLATFORM_RELEASE.md).

## Execution hosts

Local execution instances share the `agents` section of the Runtime environment. Execution scheduling, environment observations and collaboration delivery have separate owners. See [Runtime environment and Agent lifecycle](RUNTIME_ENVIRONMENT.md) for the registry, scopes and incremental context protocol.

| Mode | Loop/model | Files/commands | Lifetime |
| --- | --- | --- | --- |
| Desktop conversation | Desktop-owned Runtime | Local workspace or explicitly authorized tool environment | App lifetime. |
| Local CLI | Private local Runtime shared by CLI windows | Current/bound workspace | Independent from App; separate sessions. |
| SSH project | Loop remains local | Selected SSH/SFTP directory; `environment:local` still means local | Local host owns connection; lost commands are not replayed. |
| Independent worker | Its own Runtime/model/credentials | Worker host/tools | Node service owns accepted jobs after client disconnect. |

SSH projects need no remote CardBush service. SSH worker connections instead carry HTTP/events over SSH channels to a remote loopback service, without a local listening forward. They may share an SSH record, not task/configuration ownership. Standalone Agents chats and CLI remote-chat selection have been removed; remote services are registered workers used through subagents/Team.

## Shared core and adapters

```mermaid
flowchart TD
  UI[Local App and child inspector] --> Desktop[Electron Product Host]
  CLI[Local CLI] --> Local[Private Node host]
  Desktop --> Runtime[Shared Runtime code]
  Local --> Runtime
  Runtime --> Delegate[Registered subagents and Team]
  Delegate --> Transport[Authenticated HTTP or SSH]
  Transport --> Service[Independent Node worker]
  Service --> Core[Same Runtime code, independent state]
```

| Module | Responsibility |
| --- | --- |
| `bush-protocol` | Typed/validated commands, events, sessions, tool and interaction contracts. |
| `bush-runtime` | Loop, turns, history, permissions, context maintenance and native tools. |
| `bush-product-agent` | Product instructions, time snapshots, model parameters and turn construction. |
| `cardbush-product-host` | Model/plugin/MCP/sandbox/maintenance commands and configuration; injected host capabilities. |
| `bush-provider-openai` | Responses, Chat Completions and Anthropic Messages projections, streams, replay and provider differences. |
| `bush-mcp-client` | MCP lifecycle and tool/resource calls. |
| `bush-runtime-electron` | Typed Runtime clients/transports, also reused by Node despite its name. |
| `cardbush-platform` | System capability, shell and native program resolution; browser-safe and Node exports separated. |
| `runtimeHostController.mts` / `runtimeHostWorker.mts` | Desktop lifecycle and shared worker entry. |
| `agentServiceCli.mts` / `agentService.mts` / `agentRuntimeHost.mts` | Node entry, durable HTTP queue and Worker host, without launching Electron. |
| `productHostController.mts` | Shared product commands bound to host settings/plugins/maintenance. |
| `assistantConversation.ts` / `conversationJournal.ts` | Continuous assistant conversation, separate journal and delegated completion feedback. |
| `realtimeVoiceService.ts` / `src/features/voice` | Realtime provider, application call ownership, audio/context bridge. |
| `src` | React presentation, authoritative event consumption, page history and host adapters. |

A file under `electron/` does not imply an Electron runtime dependency. Conversely, the complete desktop installer is not the server distribution.

`RuntimeCacheMaintenance` owns the maintenance lease, idle collection timers, and cancellation. `InMemoryRuntimeHost` determines admission from active sessions, tasks, and plugins. Each store determines which data is still referenced. Session deletion acquires the lease before resolving its scope. Foreground commands can interrupt idle collection, and shutdown stops the timers and aborts active collection.

`RuntimeExtensions` owns native extension registration, enablement, replacement and command dispatch. The Runtime host supplies conversation, environment and tool interfaces. The active generation publishes tools and conversation notices. Retired generations finish accepted calls and environment reads before cleanup. Package replacement and removal wait for the extension's asynchronous cleanup. Cancelling that wait leaves accepted operations running.

## External services and task ownership

| Entry point | Responsibility | Execution boundary |
| --- | --- | --- |
| MCP subscription | MCP Events stream or poll, or a resource inbox | Each approved route selects a local target. Only an explicit receiver gets child finals. Assistant replies stay local |
| HTTP / STDIO | Token validation, text delivery and cursor reads | A service can address existing bound threads without gaining instance management rights |
| Role webhook | The adapter supplies an isolated identity and policy. `agent-thread-client` owns continuation, observation and revocation | A role keeps its own conversation. Lookup uses both parent session and turn |
| Remote Worker | Execution and observation on another Runtime | Worker authorization and execution retain their own protocol |

The local Assistant manages service sources through `assistant_event` (list, subscribe, delete). Scheduling and external I/O stay separate. The MCP client negotiates [Events](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx), validates filters and payloads, and serializes checkpoints behind accepted deliveries per route. A heartbeat cannot advance past a pending reply. Replay depends on the server's retention and cursor support. Resource subscriptions keep their own refresh and acknowledgment behavior.

`AgentThreadService` owns grants. `AgentThreadTurns` serializes MCP and text admission per child and rechecks authority at dispatch. Different children can run concurrently. `SubagentTaskStore` owns execution outcomes and indexes waiters by parent session and task ID. Role webhooks use bounded task waits in place of 250 ms IPC polling. Cancellation of an observation is distinct from stopping execution.

`AgentThreadStore` persists grants and message identities in `agent-threads/services.sqlite`. Initialization imports the old `services.json` in one transaction and leaves the original untouched. Only the database receives subsequent writes. Reusing a service, thread and message ID with different text is rejected. HTTP and STDIO restore unsubmitted messages on first authenticated use after restart. MCP services own their inboxes. A claimed message with no task record yields `outcome_unknown` and is never automatically run again. Acknowledged receipts retain compact replay identities until revocation. Live backups must include committed WAL data.

Plugin background acknowledgements and activation records share `SessionIdSetStore` with the existing filenames and JSON array format. This store, attachments, MCP App context and observations use `KeyedSerialQueue` to serialize updates to each object within a process. Settled queues are released. Each Runtime and Electron worker uses `RuntimeShutdown` to share a single shutdown across callers, attempt all cleanup steps and aggregate failures.

### Assistant result delivery

`AssistantTaskMonitor` waits for live child completions by parent session and task ID. Restored workers and snapshot-only adapters require periodic refresh. Each timer rechecks which tasks still need a query. Reset and shutdown abort waits and prevent callbacks from a previous generation from waking a new conversation.

`AssistantResultBatch` selects results by original message IDs within one reply. It journals notices, appends result references with the model context and then acknowledges delivery. If the context append fails, the next execution can reclaim the notices. Live receipts and recovered references settle through `TaskResultDelivery`. A receipt from an earlier attempt cannot end observation of a newer one. Cleanup errors are reported separately so the next reply can proceed.

`runtimeExecutionQueries.ts` advertises and handles tool records, source and file references, event replay, compaction history and task queries in one table. The host retains the ordering of cache maintenance, cancellation and extension dispatch. Host shutdown interrupts waiting queries. Cancelling or timing out a read leaves the underlying task running.

### Assistant requests and workspace operations

Before each model call, `AssistantConversation` consumes guidance and task results, then passes the current request and tools to `assistantRoundContext.ts`. Foreground requests preserve journal order and refresh bridge status on retry. Reports read only the original brief, the matching receipts and facts for that round. Compaction takes complete exchanges and preserves the active input and the two most recent units. Cancellation stops further source reads and model submission.

`RuntimeWorkspaceAdmissions` owns pending turn counts, tool record protection and workspace actions. A switch checks the session and descendants and honors cancellation until rebind. After rebind the host finishes committing the matching session metadata. Ordinary deletion also protects the parent workflow. Closing a temporary shadow covers only the shadow and its descendants. `workspaceSessionScope` indexes session metadata and uses task records to include child relationships missing from the snapshot. Task records establish relationships. Only pending admissions and running turns hold the turn lock.

These paths previously lived in the model loop and the Runtime host. Command entry points, cancellation signals and persistence formats are unchanged. A single admission check replaces the separate workspace counters and repeated relationship scans. `assistantRoundContext.test.mjs`, `workspaceSwitch.test.mjs` and `cacheMaintenance.test.mjs` cover retry isolation, cancellation, delayed receipts, shadow lifetimes and concurrent actions.

## Workspace builds and regression tests

The root `runtimeWorkspaces` list names the packages shipped with the application. `scripts/lib/runtime-workspaces.mjs` orders them by declared dependencies for builds, desktop freshness checks, Agent and npm packaging, development tests and release tests. Register each new workspace directory, declare its direct dependencies, provide public entry points and include tests. Independently released plugins retain their own build process.

- `npm run test:architecture` checks dependency declarations, cycles, private imports, build outputs, renderer boundaries and test discovery.
- `npm run test:runtime` builds once and tests the selected workspaces. Windows scope tests run separately because other writers on the account invalidate the authorization cache.
- After `npm run build`, desktop startup checks also cover locales, prompts, templates, the bundled chatroom plugin and build scripts. Native host verification precedes publication. A transient file lock retries only the atomic manifest replacement.

## Windows and loading boundaries

Desktop startup, retry and exit share resource cleanup. Failed startups retain the original error and log each cleanup failure separately. Exit stops new requests and lets the Product Host finish. SSH and plugin networking close after Agent connections and account services finish.

`src/main.tsx` chooses the window role before loading main workspace, companion or shadow conversation, with retry on load failure. Windows share presentation components, not ownership of workspace hooks. Preload retains the latest companion state so lazy subscribers receive initial state.

Office/3D previews use separate HTML entries. Vite splits by actual ownership, not shared preload helpers. Protocol defaults to ESM; voice's CommonJS entry is generated from the same source, avoiding duplicate validation libraries and divergent tool schemas. Execution inspection lazily chooses read-only history or a continuing child; opening history does not initialize the child adapter. Scene/desktop panels load on demand and retry locally.

`modelPreviewMain.ts` handles reads/cancellation/progress/errors; validated Blender scenes then load `sceneView.ts` for glTF/WebGL. Retry/close cancels conversion and disposes graphics. Three core/WebGL and spreadsheet codecs remain behind their actual use boundaries and cache independently. Do not arbitrarily split chunks or raise the warning threshold.

`test:renderer-boundaries` inspects production dependency closure: previews do not load chat, companion does not load workspace, shadow avoids useCardbushChat, browser avoids duplicate CommonJS Zod, and loading/error UI avoids early Three. It also checks the existing 500 kB chunk bound. Bundle size is not runtime memory. Native dialog cancel/close goes through `dialogEventHandler`; child/file-dialog events cannot close a parent.

The Web sign-in page loads the workspace after authentication. The workspace loads organization administration when the user opens it. Module failures can be retried in place. The release test verifies both loading boundaries, enforces the existing 500 kB per-chunk limit, and reports the full static dependency size for each entry.

Components, Creation, Team and Plugins load through their own page entries. `FeaturePanel` owns the common heading, loading state and page map. `feature-surface.css` styles the shared shell. Skills are available in Plugins, child Agents in task details and registration, workflow editing in Team, and terminal execution through Runtime tools and SSH. The old panel, its styles, and unused desktop terminal/workflow channels were removed after checking page mappings, style references and preload/IPC consumers. Existing workflow files, Runtime tools and published protocols still use their established entries.

The home component library owns its IPC, SQLite lifetime and file subscriptions. The workspace can read and edit the full library. The companion window can read component IDs and titles for Assistant references. The calendar import Worker reports message keys and field details, which the Electron main process renders in the current App language. Browser menus and desktop notifications use the same language catalogues.

## Conversation facts and settings

Local chat shares useCardbushChat, ChatPanel, composer and Runtime event semantics. Remote child inspectors retain the original host context through `conversationHost.ts`; remote paths are not local file paths. Services persist inputs before acknowledging and clearing only the matching draft. Same-session execution is sequential; other sessions remain independent. Retried submissions retain identity/content. Stream reconnect is separate from send; unsubscribe never means stop.

Tool start/return/failure comes from Runtime events; display titles, history summaries and archive locators are not new execution. Navigation stores location, not secrets/drafts/results; background streams do not add history. In-page Back resolves its route parent even if browser history was evicted; window forward/back remains chronological.

Settings manages the current Product Host. Worker configuration is independent, with no automatic connection sync. Theme/language/fonts/shortcuts are UI preferences. Gate new fields on declared capabilities. Model connections have explicit apiProtocol/custom headers and immutable provider-binding revisions. Inject conversation headers per request, never mutate a shared concurrent binding.

Desktop model catalogue reads return a `revision`, and whole-catalogue saves include an `expectedRevision`. The Product Host compares the revision under the configuration file lock. Successful catalogue writes and per-model reasoning changes advance it. On conflict, the desktop reloads the host snapshot and drops pending saves based on the old revision. Published unversioned calls and authoritative Web tenant provisioning keep using the existing command.

ModelProviderRegistry selects adapters only. Adapters project messages and normalize streams; they neither execute tools nor own history or next-round decisions. `executeModelRound` collects normalized events, and Runtime owns tools, permissions, retry, stop, compression and recovery. Signed provider reasoning stays opaque replay data, not a second loop state.

## Assistant and voice

The fixed personal-assistant journal records page content, internal transcripts, receipts and summaries separately from ordinary SessionStore/Turn logs. Message-ID idempotency and reset generations reject late writes. UI uses explicit source/visibility, not text heuristics. Assistant text uses the shared model round and publishes its final reply directly. Assistant voice calls also expose `page_write` for written material. Execution tasks use existing child dispatch, permissions and persistence. Realtime follows the same ownership principles without directly executing filesystem/terminal tools in the conversational parent.

`AssistantManagement` adds six direct tools to text and transcription-backed model turns: `schedule_task`, `scheduled_results`, `search_plugins`, `list_plugin_commands`, `assistant_event` and `update_task_plan`. Both declaration and invocation intersect this allowlist with the parent's actual capabilities. Catalog queries inspect the full parent tool scope without exposing a generic execution gateway. Calls reuse `ToolExecutionCoordinator`, plugin hooks, permission grants and `ToolExecutionStore`; management calls within a round run serially. Schedules save full parent execution settings in the existing scheduler. Overall plans use `CoordinationStore` with a durable `plan_cleared` reset event. Journal snapshots include the plan and pending permissions; the UI reuses Work summary and permission cards, answering the same broker. No new child type, scheduler or permission policy is introduced.

Assistant model/effort belongs to personal-assistant, not the current ordinary composer. Fork children inherit the current parent model/binding/effort/budgets on initial and completed-task continuation while retaining child identity/history/instructions/limits. Active guidance does not change an in-flight model; explicit clean configuration remains separate. Voice uses its own model connection.

Assistant no longer selects a direct remote host. It assembles registered workers/Team locally; continuations retain role/service/task ownership. File transfer is explicit and no parent history/OAuth/model credentials are copied. `applicationVoiceSession` owns microphone, playback and execution bridge across navigation/settings/minimize. Controls follow the owning composer/capsule; draft dictation remains bound to the visible page and cancels unsubmitted capture on leaving. Hangup and task cancellation are separate.

Realtime provider normalizes audio/context/receipts/control; the service deduplicates, applies backpressure and recovers. Voice context maintenance uses an independent text-model compression transaction and confirms new remote history before replacement; uncertain recovery rebuilds the connection without replaying tools. Secure storage encrypts voice-history transcripts/summaries; session JSONL is separate and raw call audio is not archived. Voice context summaries are not cross-session habits. See [Assistant](PERSONAL_ASSISTANT.en.md), [realtime voice](REALTIME_VOICE.en.md), [local voice](LOCAL_VOICE_MODELS.en.md).

The Windows voice helper reports failures with stable message keys. Voice IPC renders errors in the current App language. Model installation status translates failures and source titles on read, and realtime call status is translated when emitted. Voice settings, history, and model instructions retain their own stores and contracts.

## Plugins, references and presentation

Each host owns plugin installation/configuration/enablement/updates. Worker connection copies neither plugins nor configuration; dependencies/accounts belong to the target. Remote hosts cannot open a local OAuth dialog or load desktop-native renderers. App Center lists built-in pages, user apps/URLs and explicit `cardbush.applications`, not every `.app.json` MCP connection. `@` app references supply identity/entry context, not tool installation, permission or proof of execution. MCP result Apps open through real result references, not unsolicited loop popups.

MarkdownReference separates identity from resource address. Source is always a source annotation, even in image syntax; File Memo resolves its record; Apps and @ retain distinct entries. Never infer media type from a reference ID. New sources use Markdown footnotes. Legacy source numbers bind to their recorded creation or read receipts, scoped by host and turn. Unknown numbers remain literal; code/escaped text/links/user messages are not rewritten. Lookup reads saved records, not model/evidence files. Final file and full Source link correction shares one allowance: validate real identity/files and append corrections, never alter prefixes or repeat completed work.

Tool invocation lifecycle differs from process exit: returned can contain a failed/stopped process. Project long output within the common budget, preserving exit status and stderr/error tail before stdout excerpts; retain raw archives for explicit reads. Background notifications reuse that projection without automatic command reruns.

LocalPaths classifies local, SSH, network and inline resources. Resolve relative files against a known workspace; unknown schemes fail explicitly. Electron validates absolute resource paths and never joins reference IDs/web URLs/preview routes to process cwd. Errors neither rewrite history nor invoke model retry. Tool artifacts populate records/turn menus, not automatic media cards beneath execution. Explicit body links/media remain in place.

Images use bounded half-width previews; adjacent image-only paragraphs form stable galleries after Markdown parsing, without rewriting content. Reuse resolved sources, including shared remote reads. Thumbnail selection preserves transcript position. Resize preserves either bottom-follow or a historical text/image anchor; panel/layout movement is not user scrolling.

## Context, memory and remote interaction

Loop compression uses tool names, reasons, actual results and final response to produce a validated handoff, retaining necessary failures/unfinished state. It does not demand an extra summary after each loop; model compression is fallback. See [context and memory](CONTEXT_AND_MEMORY.md).

Final display, optional memory writes and organization are separate. Completion schedules local maintenance only; recall does not harvest future user messages as evidence. Predictions default to seven-day expiry; unexpired permanent habits do not age out. Memory/evidence have separate 8,000-active-record limits; token thresholds are not capacity. Explicit model maintenance uses Runtime internal tasks with unchanged model effort/output, complete-record batches, bounded concurrency, transactional commit and recovery. See [memory maintenance](memory-maintenance.en.md), with historical report scope retained.

[subagent-remote-proton](SUBAGENT_REMOTE_PROTOCOL.md) maps existing role/Team/task, queue/insert, questions, permissions and wakes into a generic interaction channel. Its experimental CardBush HTTP binding is not A2A. Worker policy intersects the parent request; lost observation is not stopped work. Scoped parent credentials, human attestation and independent A2A interoperability remain release gates.

## Isolation, data and updates

Approval/full-access controls are distinct from host sandbox settings. Auto sandbox uses available isolation in approval mode and ordinary processes in full access; required policy cannot be disabled by a child or session. Windows uses AppContainer, Linux bubblewrap. Linux detection uses trusted executables/package managers and actual probes, not a distro-name allowlist. Installation requires an explicit user action. Linux currently lacks additional seccomp and Windows Job Objects-equivalent CPU/memory controls. SSH commands do not acquire OS isolation from desktop settings. See [permissions](PERMISSIONS.md), [sandbox](EXECUTION_SANDBOX.en.md) and [process resources](PROCESS_RESOURCE_PROTECTION.md).

Desktop data lives under Electron userData; services use their data-dir. One process owns each service directory. Owner tokens are administrative, not tenant credentials. Desktop updates do not update workers. Preserve identity/token/config/sessions/plugins/marketplaces/skills and restart safely; queued jobs recover, uncertain active effects do not replay. Bundled skills update separately from user skills. Shared changes require both-host tests; platform-specific changes require relevant platform checks. Update versions, both READMEs, current guides and release notes; preserve historical release facts.
