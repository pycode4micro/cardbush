# 子 Agent 线程交接

CardBush 自有游戏或业务服务可以续接本地 Assistant 已派发的子 Agent。一项初始任务对应一段子 Agent 会话，服务用自己约定的 `threadId` 引用它。每条新消息启动该子 Agent 的下一轮，结果只交给调用服务。游戏主持负责判定合法动作和更新局面。

## 交接

1. 服务生成 UUID `serviceId` 和随机 32 字节十六进制令牌，调用 `prepare` 并提供服务名称。待绑定申请保留 15 分钟。只向 Assistant 提供 `serviceId` 和约定的线程名。
2. Assistant 为不同角色各派发一个独立子线程，可以选用已保存的 Agent 配置或提供临时 `clean` 角色指令。拿到实际 `taskId` 后调用 `agent_thread_handoff`，参数为 `action: "bind"`、`service_id` 以及 `threads: [{"thread_id":"seat-1","task_id":"实际任务 ID"}]`。不要为不同玩家、公用队列或新游戏复用现有私密席位。
3. 用户在 Assistant 审批提示中核对服务和线程。服务用 `list` 等到 `bound`，按已授权的线程提交消息。用户可让 Assistant 用 `action: "revoke"` 和 `service_id` 撤销。撤销后服务无法继续提交或读取，已接纳的回合可由 Runtime 正常收尾。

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
