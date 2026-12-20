# Background MCP waits and subagent continuation

[English](ASYNC_TOOL_AND_SUBAGENT_CONTINUATION.en.md) · [简体中文](ASYNC_TOOL_AND_SUBAGENT_CONTINUATION.md)

[中文](ASYNC_TOOL_AND_SUBAGENT_CONTINUATION.en.md) | [Documentation](README.md)

This is a CardBush host capability. Plugins provide ordinary MCP tools; they need no knowledge of CardBush sessions, parent/child ownership or reverse wakeup protocols.

## Background tools

Load the complete target schema with `get_tool_schema`, then call `start_mcp_tool` with `name`, original `arguments` and bounded `max_wait_ms`. Optional `repeat_while`:

```json
{ "path": ["structuredContent", "status"], "equals": "timeout" }
```

The condition must come from the tool's declared result structure. The host repeats only on an exact path/value match, without asking the model, retrying errors or altering arguments. The default budget is five minutes, maximum one hour. Only MCP tools declaring `readOnlyHint=true` are accepted. This hint grants no permission: each call still checks discovery, the current definition, child restrictions, approvals, Hooks and original timeouts. A definition change stops repetition.

Startup immediately returns `task_id`. The model may continue independent work. When the answer depends on outstanding results, call `wait` once with all outstanding `task_ids`. The model pauses until every selected task settles, guidance arrives or a decision is needed. `tasks` reads and controls existing work. An internal `background_tool_result` delivers the result once at the next model boundary. Each execution remains in the journal. For serial steps with a deadline, use the original tool's wait or timeout. Stopping a Turn cancels that Turn's background calls.

The host can keep a Turn active until a turn-owned task delivers its result. Independent child threads use the delivery route registered for their conversation. In ordinary conversations and Assistant, `automatic` child and Team results can wake an idle conversation. A delivered version cannot wake it again. A stopped conversation stays stopped.

## Terminal completion

`exec_command` defaults to `notify_on_exit=true`. A foreground wait remains limited to 30 seconds. A still-running command returns `terminalSessionId`, `completion_notification=true` and `completion_task_id`. This is not an execution timeout; do not restart the command.

Continue independent work or use `wait` with `task_ids=[completion_task_id]` to wait for exit. The host observes and delivers the completion notification. Use `exec_command.timeout_ms` to limit command execution itself.

In ordinary conversations, `result_delivery=automatic` lets a reply finish while the command runs. The host delivers the exit to the next model request in the same conversation or wakes an idle conversation. At the automatic wake limit, `next_turn` queues delivery until the conversation runs again. Explicitly call `wait` when the answer depends on the exit. Child and Team node turns retain their own completion barriers.

Local/cloud Agents observe real process exit and output-stream closure in their Runtime. Direct SSH uses its private bridge to observe the remote channel with bounded host waits. This neither polls the model, reruns commands nor consumes manual-poll output. Each notification contains the real exit code, a short log and full-log archive reference. The originating task and turn identify one delivery. The host appends it to the context and journal without overwriting the launch receipt or adding another tool call on history reopening.

Stopping the Turn/cancelling notification detaches observation without killing the process. Use `terminal_stop` to terminate it. Set `notify_on_exit=false` for persistent services or interactive processes. Observation lasts at most one hour; expiry reports that the process is still running without inventing success or killing it. Restart does not restore/replay commands.

## Subagent continuation

Pass this to `subagent`:

```json
{ "prompt": "Continue with the follow-up issue", "task_id": "previously-returned-taskId" }
```

A running task receives guidance and returns `message_queued` without duplicate dispatch. A finished task gets a new task/Turn in the same child session. Its history, original prefix, model and execution host remain. Tools/permissions are the intersection of the original configuration and current host restrictions; concurrent continuation of one child session is rejected. Only the owning parent can continue ordinary children; Team owns its nodes. A changed parent workspace cannot implicitly move an old child.

Original execution configuration is persisted under `subagent-context` and combines with session persistence for restart continuation. This works only for tasks with saved configuration; older finished tasks without it fail explicitly rather than guessing permissions/history. Retain returned task IDs. Plugin chat credentials remain in each Agent's own context.

The `wait` receipt uses the `tool` role to settle its call ID and returns `wake_reason`, status and `result_delivery`. Check individual states after an early wake. Runtime appends the later result as a named internal `user` event. Assistant can attach delivery instructions in a `developer` message with the in-place `user` fallback for compatible providers. Use `tasks inspect` to read stored results.

The text Assistant uses the shared Runtime `tasks` tool. Realtime voice's `tasks action=inspect` returns status and registers asynchronous notifications. `tasks action=conversation` pages through conversation records. Discover local and plugin Agents in `registered_agents` from `list_subagent_options` and dispatch by `agent_id`.

## Verification

`backgroundToolCalls.test.mjs` covers independent work, model-free repeated waits, cancellation, Turn isolation, permissions and Hooks. `subagentResume.test.mjs` covers rebuilt-host context/model preservation, ownership, concurrent-continuation rejection and any-mode waits.
