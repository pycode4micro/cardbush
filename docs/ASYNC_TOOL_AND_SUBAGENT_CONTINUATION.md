# 后台 MCP 等待与子代理续接

[English](ASYNC_TOOL_AND_SUBAGENT_CONTINUATION.en.md) · [简体中文](ASYNC_TOOL_AND_SUBAGENT_CONTINUATION.md)

这是 CardBush 宿主能力。插件仍提供普通 MCP 工具，不需要识别 CardBush 会话、主子关系或实现反向唤醒协议。

## 后台工具调用

先用 `get_tool_schema` 加载目标工具完整 schema，再调用 `start_mcp_tool`，传入 `name`、原始 `arguments` 和有界 `max_wait_ms`。可选 `repeat_while`：

```json
{ "path": ["structuredContent", "status"], "equals": "timeout" }
```

条件必须来自目标工具声明的结果结构。宿主只在指定路径精确匹配时续调，不重新请求模型、不自动重试错误、不修改工具参数。默认预算五分钟，最多一小时。只接受声明 `readOnlyHint=true` 的 MCP 工具；这个标记不授予执行权限，每次调用仍经过发现检查、当前定义检查、子代理约束、审批、Hook 和工具原有超时。定义变更后停止续调。

启动立即返回 `task_id`，模型可以继续其他工具。需要结果时，一次调用 `wait` 并传入所有待完成任务的 `task_ids`。等待期间不请求模型。所选任务全部结束、收到新消息或需要决策时，Runtime 唤醒模型。`tasks` 负责查询、读取和控制。结果通过内部 `background_tool_result` 在下一模型边界交付一次，执行记录保留各次调用的结果。需串行等到工具完成或到期时，调用原工具，使用它支持的等待或超时。停止当前 Turn 会取消该 Turn 的后台调用。

对于绑定在当前 Turn 的后台操作，宿主在完成回执送达前可以保持 Turn 活动。独立子线程按已登记的会话投递方式送达。普通会话和 Assistant 中，标记为 `automatic` 的子代理和 Team 结果可唤醒空闲会话。已交付的同一版本不会再次唤醒，已停止的会话不会自动重启。

## 终端完成通知

`exec_command` 默认 `notify_on_exit=true`。单次前台等待仍最多 30 秒；命令没有结束时返回 `terminalSessionId`、`completion_notification=true` 和 `completion_task_id`。这不是执行超时，不能重启命令。

模型可以先做独立工作，也可以用 `wait` 和 `task_ids=[completion_task_id]` 等待退出。完成通知由宿主监听和送达。需要限制命令本身的执行时间时，使用 `exec_command.timeout_ms`。

普通会话收到 `result_delivery=automatic` 后可以直接回复并结束本轮。终端退出时，宿主优先在当前会话下一次模型请求前交付。会话空闲时，结果可唤醒新一轮。达到连续自动唤醒上限时，`next_turn` 表示留待下次会话执行时交付。依赖退出结果的回复需要显式调用 `wait`。子代理和 Team 节点仍然在自身执行范围内完成交付。

本地和云 Agent 在各自 Runtime 内监听真实进程退出及输出流关闭。直接 SSH 通过私有桥接观察远端通道退出，在宿主续接有界等待，不触发模型轮询、不重跑命令、不读走手动 poll 的输出。通知包含真实退出码、简短日志和完整日志归档引用，按原任务和轮次去重。通知单独追加到上下文和执行日志，不覆盖启动回执，也不会在重新打开会话时多出一条工具调用。

停止 Turn 或取消通知会解除观察，不会因此终止进程。终止进程仍使用 `terminal_stop`。持续运行的服务、等待交互的进程应设 `notify_on_exit=false`。观察最多持续一小时，届时若仍未退出，返回仍在运行的事实；不伪造成功或结束进程。程序重启不恢复或重放这些命令。

## 子代理续接

```json
{ "prompt": "继续处理后续问题", "task_id": "先前返回的 taskId" }
```

以上参数传给 `subagent`。任务仍在运行时立即追加指导，返回 `message_queued`，不重复派发；任务已结束时生成新的任务与 Turn，保持原 child session。子代理自己的历史、原始前缀、模型和执行主机保留。工具与权限取原配置和当前宿主限制的交集，同一 child session 不允许并发续接。只允许原父会话续接自己拥有的普通子代理，Team 任务仍由 Team 管理。父会话工作区已经变化时拒绝隐式移动旧子代理。

原始执行配置写入运行数据目录 `subagent-context`，配合既有会话持久化可在重启后续接。只对保存了这份配置的任务生效；旧版本已结束且缺少配置的子代理会明确报错，不猜测其权限或原始上下文。新任务应保存返回的 taskId；聊天室等插件的成员凭证仍由各代理自己的上下文持有。

`wait` 通过 `tool` 回执返回 `wake_reason`、各任务的最新状态和 `result_delivery`，结算当前调用 ID。提前唤醒时以各任务状态为准。Runtime 之后把完成结果作为带名称的内部 `user` 事件追加。Assistant 可以同时追加 `developer` 角色的投递说明，兼容接口在原位置使用 `user`。`tasks inspect` 可读取已保存的结果。

文字 Assistant 使用共享 Runtime 的 `tasks`。实时语音的 `tasks action=inspect` 返回状态并登记异步通知。`tasks action=conversation` 分页读取交流记录。本地与插件 Agent 统一从 `list_subagent_options` 返回的 `registered_agents` 发现，用 `agent_id` 派发。

## 验证

`backgroundToolCalls.test.mjs` 验证独立工作、无模型轮询续等、取消、跨 Turn 隔离、权限与 Hook；`subagentResume.test.mjs` 验证宿主重建后的上下文保留、原模型、所有权、并发续接限制和 any 等待。
