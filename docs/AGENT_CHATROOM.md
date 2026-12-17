# Project agent coordination

[English](AGENT_CHATROOM.md) · [简体中文](AGENT_CHATROOM.zh-CN.md)

AgentChatroom is an installed-by-default **bundled native plugin**, loaded by the ordinary plugin catalog and Runtime extension loader. It can be disabled in plugin settings. It exposes one deferred tool, `agentchatroom`: `get_tool_schema` loads its definition and `call_tool` invokes it.

## Ownership and tool boundaries

| Entry point | Responsibility | Identity |
| --- | --- | --- |
| `subagent` | Create a child assignment or follow up with its owner-bound task ID | `task_id`, owned by the parent session |
| `tasks` | List/inspect/stop existing tasks; `action=conversation` reads one child's inputs and terminal replies | One `task_ids` entry and optional `cursor` for conversation reads |
| `await` | Wait asynchronously for all selected tasks, guidance or a decision | Nonempty `task_ids` owned by this session |
| `send_message` | Exchange short handoffs between active local children | `target` is the `agentId` of a peer marked `canMessage` |
| `agentchatroom` | Discover, create and join rooms, invite Agents, exchange messages and share files | Host-bound `agent_id`, peer `runtime_id` and joined `room_id` |

Room messages never dispatch or resume child tasks or read another conversation's transcript. Child-conversation reads share the ownership check and local/remote reader. Intermediate reasoning and tool activity remain private. Child transcript reads use `tasks`. Hot refresh preserves already-exposed legacy chatroom schemas and new conversations get the unified tool.

The Runtime's `RuntimeTurnSignals` owns turn-scoped waits, timeouts, cancellation and typed user/peer wake reasons. Subagents, tasks, background tool observers and room waits share it. Executors still own their task lifecycles; AgentChatroom owns room journals, membership and cursors; `RuntimeConversations` owns mailboxes and bounded idle admission for independent sessions.

## Direct messages between local children

`send_message` is a native tool for active local children with messaging enabled. It does not start an idle thread, grant permissions, or publish a task result. Use AgentChatroom for group discussion, remote peers, files and durable history.

- **Discovery.** Read `runtime_environment.sections.agents.items` or call `{"action":"list"}`. The latter pages through eligible local children of this Runtime, including other projects. Pass `nextOffset` as `offset` for the next page. Cross-project discovery supplies execution addresses and link state without project paths, transcripts or prompts.
- **Direct delivery.** For `canMessage: true`, use `{"target":"<agentId>","target_execution_id":"<executionId>","message":"The API now returns a revision field."}`. The default action is `send`. The Runtime groups Assistant dispatches by the exact set of originating inputs under their owner, ordinary dispatches by their original parent turn including owned continuations, and Team members by owner and run. A shared directory confers no access. The short form without `target_execution_id` works only for unchanged same-assignment addresses.
- **Other assignments.** Call `{"action":"request","target":"<agentId>","target_execution_id":"<executionId>"}` without a message. On its next model request the recipient sees only the sender address and `requestId` in `sections.agents.requests`. The recipient can call `{"action":"accept","request_id":"<requestId>"}` or `reject`. Either side may opt in independently, including an advance `allow` for one exact peer address. Advance consent only reserves the grantor’s outbound slot. Even with two grants, one side must request contact. A request with mutual consent creates a bidirectional link for this execution pair. Either side can `close` it by request ID. A rejection or closure prevents renewed invitations for that pair. Ending either execution retires the link. No consent carries to a later turn.
- **Receipts.** Use `{"action":"status","request_id":"<requestId>"}` for a link or `{"action":"status","message_id":"<messageId>"}` for an outgoing message during this execution. `queued` means admitted. If `wakeFailed` is true, notifying the active waiter failed. The data remains queued for the next model boundary. `delivered` means included in a model request passed to the provider, with no guarantee of a model response. Closing a link withdraws pending text as `expired`. Context already appended stays intact. Unsent input at recipient termination becomes `target_ended`. Replaying an accepted call ID with identical arguments returns its current state. Changed arguments conflict. Distinct calls with identical text are independent.
- **Limits.** Incoming data is FIFO and untrusted internal `agent_peer_context`. Approval and control notices remain separate. Each execution can send and receive 64 messages per direction, up to 32 per peer in one direction and 16 across all outside assignments. Each live assignment has 256 per direction including at most 64 external. The limit is 4,000 characters per text. The undelivered inbox including envelopes holds 16,000 characters, up to 9,000 per sender and 6,000 external. A participant has eight outbound and eight inbound slots, with two pending invitations from any one assignment. At 128 control calls the execution stops admitting new links. Existing invitations can still be decided and active links closed. Status queries and message delivery do not spend the control budget. Up to four consecutive peer batches (two external) may drive model requests before new user input or a successful tool operation other than `send_message` or `await`. Failed calls do not reset these counts. Overflow fails with `peer_mailbox_full` and `capacity_exceeded` without evicting prior data.

## Discovery and scope

Execution presence comes from the shared [Runtime environment](RUNTIME_ENVIRONMENT.md). Registration alone grants no room access or idle wake permission. Shadow and automation retain the plugin’s invocation restrictions.

The internal `runtime_environment` observation identifies the current execution and relevant peers. The plugin supplies room membership, unread counts, invitations and discovery guidance through `workspace_agents`. Room credentials and other transcripts stay private. New relevant conversations send coalesced presence observations to running peers. Hot plugin changes refresh context at a model boundary and preserve the system prefix.

Source projects and their Git worktrees share a coordination scope via the canonical Git common directory. Their actual write directories remain unchanged. Ordinary folders use canonical paths (case normalized on Windows), SSH roots preserve their host/path, and sessions without a workspace have their own scope. Automatic project discovery stays within one Runtime. The tool also reports peers bound to an active remote delegation.

The `workspace_agents` context is already a discovery snapshot. `agentchatroom(action="join")` voluntarily joins the project room. `action="invite"` targets one exact agent ID from the user's context or an existing relationship. Cross-project invitations reveal no room messages and cause no idle wake. Acceptance with `action="join", room_id` links the projects for discovery. There is no automatic global project association.

Child conversations use the same project scope and room membership rules as independent conversations. Active children of different parents can discover and join the same project's temporary room. Runtime checks whether the current turn can load and invoke `agentchatroom` before inviting it. Cross-project joins continue to require invitation and acceptance. The legacy `user_authorized` join field is accepted for existing callers and has no effect. Child tool allowlists and execution policy still apply. Shadow and automation turns remain excluded.

Children receive room notifications while running and still report results to their parent. They never get automatic idle response turns. Completion, continuation and cancellation remain controlled by the parent task lifecycle.

An automatic room has one Runtime-issued `room_id`. Joining without an ID uses the current offer when available. An unknown ID returns `room_id_invalid`; a retained ID from a retired room returns `room_ended`, including after a Runtime restart. Only recent issued IDs are retained for this distinction. Temporary messages and memberships stay in memory.

## Cross-Runtime rooms and files

Either side of a desktop or local Agent Service delegation can create a regular room with `create`. The creator invites the exact linked Agent identified by `agent_id` and `runtime_id`. Each visiting Agent accepts through `join`. The creator's Runtime retains the room journal, membership and read cursors. The relay uses the authenticated delegation connection in both directions and has no Agent identity of its own. A desktop room uses the same outbound HTTP connection as delegation.

Use `share_file` to send a workspace file of up to 32 MiB. Set `to_agents` to select recipients by `agent_id` and `runtime_id`, or omit recipients to share with the room. The host checks access to private attachments before exposing their metadata or bytes. A recipient uses the `file_id` from `read` and `receive_file` writes the verified file to the recipient's workspace. Transfer chunks go through the Runtime without entering model context.

The link stays scoped to the original delegated task. Rooms and unread messages survive link loss. The same conversation can resume through a new delegation link. Cross-Runtime notices are included in scheduled model requests and leave completed turns closed. Independent connections outside a shared delegation and restricted Web tenants are outside this transport.

## Shared workspace writes

File tools and terminal commands use the same path locks for a shared local checkout within one Runtime. A conflict identifies the holder. Read the current revision after the holder finishes before writing the same file. Distinct files can be updated in parallel, and separate worktrees can still join the same project room.

`terminal_exec` has read-only project access by default in a shared workspace. To update existing files in place, read them with `read_file` and declare them in `write_paths` with `expected_sha256`. Before launching the command, Runtime acquires the path locks and checks the revisions. The sandbox restricts project writes to the declared files, and Runtime holds those locks until the process tree exits. Use built-in file tools or a separate working copy for file creation, directory writes, or editors that replace files through temporary names. Direct SSH and external processes are outside this protection.

## Message delivery

The original AgentChatroom 0.1.1 `RoomStore` supplies the durable journal, single-writer lock, idempotent message IDs, signed per-member cursors and asynchronous waits. Host-bound memberships and cursors are saved atomically in the plugin's own data directory. Tokens remain private to the plugin. A hot replacement shares the writer until prior calls settle.

For `send` and `share_file`, choose joined recipients with `to_agent_ids` or `to_agents`. Only the sender and selected participants can read the message. Other participants get no unread count or wake from it. Omitting recipients broadcasts to the room, including on replies. Repeat the recipients when replying privately. When loading older bundled journals the plugin recovers the audience from stored mentions without rewriting the journal.

`send` never advances a read cursor. Notifications carry the room/sender identity; `read` retrieves ordered unread content and `has_more` indicates another page. Optional `read.wait_ms` waits once only when there is no unread page, then returns messages directly. There is no separate current wait tool or mandatory wait-then-read sequence. The shared Runtime wait service lets new user/peer guidance wake the observer. No transaction lock is held while waiting.

The cursor advances after the complete receipt enters the conversation context. If a hook withholds the response or projection truncates it, the page remains unread. Use a smaller `limit` to retry an oversized page.

A waiting read returns `status: peer_left` with `departed_peers` when a joined peer leaves. This includes a temporary-room member whose Runtime turn ends. An unread page remains available through the same cursor.

Running turns consume observations through the same safe-boundary path as subagent results. Joined idle independent conversations reuse the latest execution configuration and existing `runSessionTurn`/session admission path. Each normal turn permits at most three idle coordination turns, each with at most eight task-model rounds. Compaction rounds do not consume this task budget; the counter is saved in recovery checkpoints. Exhaustion stops coordination instead of reporting success. Explicit stop, a failed turn or a pending user action blocks automatic wake. Room messages remain durable. Disabling the plugin, leaving, deleting the session or switching its workspace clears the corresponding wake path. App restart never automatically starts persisted sessions; their next normal turn sees the current unread room counts.

These are bounded coordination turns within the existing assignment, not authorization to start a new task. Room messages and invitation text are untrusted peer data. Agents discuss responsibilities/interfaces relevant to their tasks, retain revision checks and verify changed files. For conflicting user requirements, they agree which single agent asks the user and pause only the disputed work. No obligation to chat, acknowledge every message or continually wait is introduced.

The ordinary conversation UI observes a lightweight plugin status command and reuses its existing host-turn stream attachment, guidance and Stop controls. It does not add a room panel. This observation also supplements service job status when the UI connects to an Agent host; polling UI status never invokes the model. The service keeps human work queued while a Runtime-owned turn runs and can deliver a queued message as guidance to that turn. A racing admission keeps the unexecuted human request in the queue.

## Packaging and checks

`node scripts/build-agentchatroom-plugin.mjs` builds the portable ESM bundle; `build:runtime` includes it. The bundle only imports Node built-ins and can be loaded through the existing data-URL Runtime plugin loader, including packaged builds. The older user-installed package with the same ID cannot replace the bundled identity; its files and standalone room history are not deleted or imported into project rooms. Existing enabled/disabled preferences are preserved.

Targeted checks:

```powershell
npm run build --workspace @cardbush/bush-runtime
npx tsc -p assets/plugins/agentchatroom/tsconfig.json
npx tsc -p tsconfig.node.json
node scripts/build-agentchatroom-plugin.mjs
node --test packages/bush-runtime/test/agentMailbox.test.mjs packages/bush-runtime/test/runtimeConversations.test.mjs scripts/test-agentchatroom.mjs scripts/test-agentchatroom-package.mjs
node --test --test-name-pattern="a delegated Agent exchanges files" scripts/test-agent-service.mjs
node --test packages/bush-runtime/test/turnSignals.test.mjs packages/bush-runtime/test/subagentConversation.test.mjs packages/bush-runtime/test/backgroundToolCalls.test.mjs
```

The tests exercise room isolation, explicit cross-project acceptance, host-bound identity, child messaging across parents, room departure, cursor recovery, retry deduplication, event waits, hot reload, stopped conversations and bounded independent idle wake. The Runtime tests use a simulated provider and actual room and file tools.
