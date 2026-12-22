# 会话事件、提醒与订阅

按时间或本机条件跟进时，在当前会话请 Agent 注册计划。例如「每周一上午九点（上海时间），在这个项目里检查构建结果。」Agent 使用 `assistant_event`，成功回执中的 `eventId` 与 `nextAt` 可用于核对、修改和取消。

按外部业务变化触发时，先查 [MCP Events](agent-threads.md#mcp-events)。同一工具用 `service.routes` 订阅外部事件，可[直接唤醒值班员工](agent-threads.md#直接唤醒注册型-agent)。有事件源时无需另建定时任务来轮询。以下计划参数只用于本机调度。

- `create` 注册一次性任务，`at` 使用含时区的 ISO 时间。普通会话的 `text` 要写明执行目标、输入和交付要求。到期后独立执行，沿用登记时的项目、模型、工具和权限。
- `subscribe` 注册周期事件。传入稳定的 `topic`、任务 `text` 和 `recurrence`，例如 `{"unit":"week","interval":1,"startLocal":"2026-11-09T09:00","timeZone":"Asia/Shanghai","weekdays":[1]}`。普通会话也可以用 `session_hook` 订阅该会话的 Stop、PostToolUse 或 PostToolUseFailure。Assistant 的主动跟进和桥回复继续遵守其事件偏好和来源路由。
- 用 `list`、`read` 查看当前会话的事件。修改时间或任务说明时用 `continue` 和原 `eventId`。暂停用 `pause`，恢复用 `resume`，明确取消后用 `delete`。
- 桌面端「文件 → 应用 → 事件」可以查看事件和执行记录。「个人资料 → 主动事件」可以管理事件。在执行记录中展开某一次，可以直接阅读那次保存的结果。已有计划和已读状态沿用原记录。保存和成功执行是两个不同的状态。

CardBush 的 Runtime 运行时负责检测到期时间、执行权限检查和插件唤醒。已有计划也使用 `assistant_event`。普通会话事件可以用 `run` 排入一次执行，用 `stop` 停止并暂停计划。`results` 分页查看本机各会话的执行摘要，传 `run_ids` 查看对应的完整结果。

普通会话只为最近一次到期的计划设置定时器。会话钩子触发后直接入队，需要在原会话执行时，会等该会话空闲再运行。等待期间不请求模型。Runtime 重启后会继续处理已入队但尚未开始的执行，并恢复未来的到期时间。上次已开始但没有结束记录的执行会标为中断并暂停计划，避免自动重复操作。

普通会话注册的独立执行事件结束后，在右上角铃铛中查看结果。展开消息可阅读完整结果，再展开「事件来源」可查看事件名称并打开来源会话。查看不会自动标记已读，点击对勾只确认这一条。来源会话正文不会插入提醒卡片。

## 主动事件的执行目标

本地 Assistant 和桌面普通会话都可以在 `create` 或 `subscribe` 时用 `event_target` 指定执行目标。两者支持 `at` 和 `recurrence`，Assistant 还支持 `trigger`，普通会话还支持 `session_hook`。省略目标时沿用各自原有调度方式。

用 `{"target":"agent","agent_id":"inventory"}` 直接唤醒已启用、无钩子的本地注册员工。每次触发以独立 Clean 任务执行。用户审批后，实际可用工具仍受员工配置和只读范围限制。更换角色或修改计划需要重新授权。已有本地 Clean 子线程用 `{"target":"child","task_id":"已有任务 ID"}` 续接，保留原对话。默认无工作工具，可通过 `allowed_tools` 申请原有子线程已具备的本机只读工具，例如 `["read_file"]`。已保存的 Team 用 `{"target":"team","team_id":"operations"}`。单岗示例使用 UTC+8 每日九点，主管节点必须直接依赖该岗位。

```json
{
  "action": "subscribe",
  "topic": "库存日报",
  "text": "根据当日可用材料整理缺货提醒草案。",
  "recurrence": { "unit": "day", "interval": 1, "startLocal": "2026-12-18T09:00", "timeZone": "Asia/Shanghai" },
  "event_target": { "target": "team_member", "team_id": "operations", "node_id": "inventory", "report_to": "lead" }
}
```

可在 `event_target` 中加入 `lifetime`，用 `{"until":"2027-01-01T00:00:00+08:00"}` 或 `{"task_id":"正在运行的任务 ID"}` 限定整条订阅的存续时间。单次执行的时间窗口仍由 `expiresAt` 控制。未指定期限时，周期订阅持续至用户撤销或停用。普通会话的项目定时与钩子保持原有行为。

目标和触发条件一并由用户确认。触发时直接执行，结果在本机记录并通知，不能同时指定原文提醒或桥接收件人。暂停和恢复沿用原配置。修改任务、计划或岗位需删除后重新授权。

Assistant 指定执行目标后，每个匹配的 Runtime 观察事件分别排队。正在处理的任务失败时，后续已接纳的事件保留，恢复订阅后继续执行。主动事件队列已有 100 条信号时，新匹配的事件不会入队，相关监听停止并报告 `FRIENDS_QUEUE_FULL`。恢复前请核对这段时间的业务记录。普通 Assistant 提醒仍可合并多条观察。
