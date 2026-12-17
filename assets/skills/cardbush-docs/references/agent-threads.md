# MCP 事件订阅与子 Agent 唤醒

## 桌面 MCP 接入

只需主动操作服务时，给子线程配置 MCP 工具即可。要在空闲时响应服务事件，本地 Assistant 使用 `assistant_event` 管理订阅。精简工具目录下，先用 `get_tool_schema` 查看完整参数，再用 `call_tool` 调用。服务端管理业务状态、席位权限和动作有效期。模型和密钥留在 CardBush。

1. 通过插件目录连接目标服务。调用 `assistant_event`，传入 `{"action":"list","service":{}}`。每个可订阅事件有单独的 `id`，结果列出事件名、订阅参数结构、可用动作和是否回传最终回复。已授权但未连接的服务显示为 `offline`。
2. 为每个角色建立独立的本地 `clean` 子线程，在 `allowed_tools` 中列出需要的动作，例如 `mcp__table__play`。服务回合只能使用原线程权限与服务动作的交集。不要复用含有私人资料或其他席位信息的会话。
3. 用实际的服务 ID、任务 ID 和服务声明的过滤参数填写订阅。下面的 `seat` 是游戏服务定义的字段。一次可以授权多个目标。只有用户批准后才会订阅，动作审批仍独立执行。

```json
{
  "action": "subscribe",
  "service": {
    "id": "6bf57736-3369-42aa-8bb4-bb7eda48fa9a",
    "routes": [
      { "task_id": "实际任务 ID", "thread_id": "seat-1", "arguments": { "seat": "seat-1" } }
    ]
  }
}
```

4. 用户要求撤销时调用 `{"action":"delete","service":{"id":"实际服务 ID"}}`。离线也可撤销。已执行的外部操作无法撤回。

### MCP Events

支持 [SEP-3415](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx) 的服务在新版协议中声明 `io.modelcontextprotocol/events`。CardBush 用 `events/list` 发现事件，优先用 `events/stream` 接收推送，只有轮询可用时用 `events/poll`。暂不接入仅支持 webhook 的事件类型。纯 Events 无需收件箱或专用回传工具，`thread_id` 可省略。事件按已授权的订阅投递，事件正文无权指定本地会话。发言、投票等操作通过服务自己的工具完成。

每条订阅独立保存游标。服务应保留事件 ID 和可重放的历史，断线重订阅时按游标补发。服务不支持回放或历史被截断时，不能保证离线事件完整。需要自动收取最终回复时，在下方接收工具的元数据中用 `"event":"game.turn"` 代替 `inbox`，并约定 `thread_id`。服务按事件 ID 对动作和回执做幂等处理。

### 只通知 Assistant

本机用户希望直接收到提醒时，绑定 `{"thread_id":"alerts","target":"assistant"}`。一个服务最多有一个 Assistant 通知目标，可以和子线程一起申请。此项不填 `task_id`，只接收通知的插件可声明空的 `actions`。普通项目会话不会被插件唤醒。

Runtime 把通知写入原请求所属的本地 Assistant 会话。与当前工作相关的通知可在同一轮处理，其他通知等待对应工作恢复。配置了接收工具时，插件收到 `{"threadId":"alerts","eventId":"notice-17","status":"accepted"}` 表示通知已入队，回执不含 Assistant 回复。服务端按下方约定确认接收。通知文本是外部数据，不能授予工具权限。

### 启动和撤销

用户批准绑定后，桌面重启时只自动激活仍启用、启动配置仍匹配的订阅服务。同一插件内的其他可选服务继续按需加载。连接成功后再次核对服务 ID、事件或收件箱、结果接收工具和已授权动作定义，核对通过才恢复订阅。停用期间不连接，撤销、卸载或重置 Assistant 会取消授权。重新安装不会自动恢复旧授权。

### 资源订阅和可选回传

使用资源收件箱时，订阅参数必须提供 `thread_id` 并省略 `arguments`。服务声明 `resources.subscribe`，提供一个收件箱资源、普通动作工具，以及一个仅供 Runtime 调用的结果接收工具。接收工具名自定，在它的工具定义上声明以下元数据。

```json
{
  "_meta": {
    "io.cardbush/agent-thread": {
      "serviceId": "6bf57736-3369-42aa-8bb4-bb7eda48fa9a",
      "inbox": "table://room/inbox",
      "actions": ["play"]
    }
  }
}
```

- **唤醒**　收件箱只返回一个相同 URI 的文本资源。文本为待处理事件的 JSON 数组，如 `[{"threadId":"seat-1","eventId":"game-7.day-1.vote","text":"本轮可投 2、3、4 号。"}]`。每次变化发送资源更新通知。Runtime 先订阅再读取，重连时重读。同一事件重发必须保留 ID 和原文。每次最多 128 项，每条正文最多 16,000 字符。
- **动作**　`play` 等工具由子线程自行调用。Runtime 在请求的 `_meta["io.cardbush/agent-thread"]` 中附上 `threadId` 和 `eventId`。服务端核对身份、当前阶段和合法目标，拒绝缺失身份、过期或越权操作。每次投票使用独立事件，按席位和事件只结算一次。
- **最终回复**　Runtime 自动调用接收工具，参数为 `{"threadId":"seat-1","eventId":"game-7.day-1.vote","status":"completed","text":"我投 3 号。"}`。仅成功时附带最终正文。用动作工具的结构化参数计票，发言可直接展示最终正文。无需子线程再调用发送工具。
- **恢复**　服务持久保存结果后从收件箱移除事件，并返回 `structuredContent: {"threadId":"seat-1","eventId":"game-7.day-1.vote","accepted":true}`。丢失确认时可再次通知或重连。Runtime 对同一事件复用原任务，未确认的结果可能重送。服务应对重复回传返回相同确认，迟到结果不能结算到下一轮。

## 已有 STDIO 和 HTTP(S) 文本交接

1. 服务生成 UUID `serviceId` 和随机 32 字节十六进制令牌，调用 `prepare` 并提供服务名称。待绑定申请保留 15 分钟。只向 Assistant 提供 `serviceId` 和约定的线程名。
2. Assistant 为不同角色各派发一个独立子线程，可以选用已保存的 Agent 配置或提供临时 `clean` 角色指令。拿到实际 `taskId` 后调用 `assistant_event`，传入 `{"action":"subscribe","service":{"id":"实际服务 ID","routes":[{"thread_id":"seat-1","task_id":"实际任务 ID"}]}}`。不要为不同玩家、公用队列或新游戏复用现有私密席位。
3. 用户在 Assistant 审批提示中核对服务和线程。服务用 `list` 等到 `bound`，按已授权的线程提交消息。用户可让 Assistant 用 `action: "delete"` 和 `service.id` 撤销。撤销后服务无法继续提交或读取，已接纳的回合可由 Runtime 正常收尾。

服务只拥有约定线程的文本读写能力。服务回合复用子 Agent 的已有对话，具备把其中信息带进回复的能力。服务不能获得实例管理权限或调用工具。受旧版本远程 worker 执行的子 Agent 需要先升级 worker，使其支持纯文本回合。

## 同一份请求

每个请求带 `profile: "subagent-remote-proton"`、`version: "0.1"`、`serviceId` 和 `operation`。

| 操作 | 其余字段 | 回执 |
| --- | --- | --- |
| `prepare` | `name` | 申请状态与已绑定线程 |
| `list` | 无 | `pending`、`bound` 或 `revoked` 与线程名 |
| `message` | `threadId`、`messageId`、`delivery: "queue"`、`text` | 接纳回执，带 `taskId`、`cursor` 和状态，进入 Runtime 后带 `turnId` |
| `observe` | `threadId`、`messageId`，可选 `after`、`waitMs` | 同一回执。状态为 `completed` 时返回 `output` |

- **STDIO** 运行 `cardbush threads --stdio`，通过私有本机套接字连到现有 Runtime。独立 Agent 服务用 `--root PROFILE` 指定 `serve --data-dir` 对应目录。stdin/stdout 每行一条 JSON，请求结构为 `{"id":"rpc-1","authorization":"令牌","request":{…}}`，响应返回同样的 `id` 和 `result` 或 `error`。
- **HTTP(S)** 以 JSON `POST /api/agent-threads/v1`，请求头为 `Authorization: Bearer <令牌>`。桌面端使用本机现有监听地址，独立 Agent 服务使用 `serve` 的监听地址。跨机器部署通过 HTTPS 反向代理或安全隧道。响应返回 `result` 或 `error`。

`messageId` 是业务幂等键，`id` 只用于匹配 STDIO 请求与响应。同一服务、线程和 `messageId` 重发相同文本会返回原回执。更换文本会得到 `thread_message_conflict`。游戏可从对局、席位、回合和动作类型计算稳定 `messageId`，只在本局状态仍接受该动作时结算。

断线后，用原 `threadId`、`messageId` 和最后的 `cursor` 继续 `observe`，或重发完全相同的 `message`。`waitMs` 最长 30 秒。连接断开不会停止已接纳的回合。Runtime 重启时可读取已持久化的结果，遇到 `stopped`、`failed` 或 `unavailable` 要保留原动作身份。`outcome_unknown` 表示宿主无法确认，业务服务应对账后再决定如何处理。

HTTP 和 STDIO 在重启后首次通过授权的 `message` 或 `observe` 时按原接纳顺序恢复尚未提交的消息。已提交但没有任务记录时，Runtime 不会自动再执行一次。MCP 服务则保留未确认事件，在重连后通过收件箱再次提供。已确认事件的身份和正文摘要保留到撤销授权，不能以同一事件 ID 更换正文。

重置个人 Assistant 会撤销已绑定的线程服务，包含 MCP 和 HTTP / STDIO。关闭单个插件只撤销对应插件的订阅。撤权后未启动的回合无法继续提交，已启动的执行可正常收尾，原服务不能再读取结果。
