# 项目 Agent 协作

执行状态由统一的[环境感知模块](RUNTIME_ENVIRONMENT.md)登记。`RuntimeConversations` 管理子线程收件箱和独立会话的有限唤醒。仅登记不会获得房间成员身份、通信或空闲唤醒权限。Shadow 和自动化仍遵守插件原有调用限制。

[English](AGENT_CHATROOM.md) · [简体中文](AGENT_CHATROOM.zh-CN.md)

AgentChatroom 是默认安装的**内置原生插件**，经普通插件目录和 Runtime 扩展加载器装载，可在插件设置中停用。它只公开一个延迟发现工具 `agentchatroom`：通过 `get_tool_schema` 加载定义，通过 `call_tool` 调用。

## 所有权与职责

| 入口 | 职责 | 身份与范围 |
| --- | --- | --- |
| `subagent` | 创建子任务，或针对原有任务继续分派 | 父会话拥有的 `task_id` |
| `tasks` | 列表、检查、停止；`action=conversation` 读取一个子会话的输入和终轮回复 | 单个 `task_ids`，可带分页 `cursor` |
| `await` | 异步等待所选任务全部结束，收到新消息或需要决策时提前唤醒 | 当前会话拥有的非空 `task_ids` |
| `send_message` | 在执行中的本地子线程间传递简短交接信息 | `target` 使用标有 `canMessage` 的同伴的 `agentId` |
| `agentchatroom` | 发现、创建及加入房间，邀请同伴、收发消息及分享文件 | 宿主绑定的 `agent_id`、对端 `runtime_id` 和已加入的 `room_id` |

房间消息不能分派或恢复子任务，也不能读取其他会话的记录。子会话读取复用相同的所有权检查和本地/远程读取器，中间推理与工具活动保持私有。子会话记录通过 `tasks` 读取。热刷新保留已暴露的旧聊天室 schema，新会话使用统一工具。

`RuntimeTurnSignals` 统一管理本轮等待、超时、取消及用户/同伴唤醒原因；子任务、后台工具和房间等待共用它。执行器负责任务生命周期，AgentChatroom 负责日志、成员和游标，`RuntimeConversations` 负责消息邮箱与独立会话的有限空闲唤醒。

## 本地子线程直发

`send_message` 供已获通信权限、正在执行的本地子线程使用。它不会唤醒空闲线程、授予操作权限或提交任务结果。多人讨论、跨 Runtime 协作、文件和持久记录继续使用 AgentChatroom。

- **发现同伴**。查看 `runtime_environment.sections.agents.items`，或调用 `{"action":"list"}` 分页查看当前 Runtime 下可通信的本地子线程。把 `nextOffset` 作为下一页的 `offset`。跨项目发现仅提供执行地址和连接状态，不包含项目路径、对话历史和提示词。
- **同任务直发**。对于 `canMessage: true` 的目标，可以调用 `{"target":"<agentId>","target_execution_id":"<executionId>","message":"接口已增加 revision 字段。"}`。默认操作为 `send`。在同一父会话内，Assistant 按来源消息集合归组，普通会话按首次派发轮次归组并沿用已确认的续接关系，Team 按运行实例归组。共享目录本身不授予直发权限。只有同任务且执行地址未变时，才可省略 `target_execution_id`。
- **跨任务邀请**。发起方调用 `{"action":"request","target":"<agentId>","target_execution_id":"<executionId>"}`，不能携带正文。接收方在下次模型请求的 `sections.agents.requests` 中看到发起方地址和 `requestId`，自行调用 `{"action":"accept","request_id":"<requestId>"}` 或 `reject`。双方也可以独立发出邀请，接收方还可以用 `allow` 提前同意指定执行地址的请求。预授权只占授权方的发起名额。即便双方都预授权，也要有一方实际发出请求。双方同意后建立双向连接。任一方可通过 `close` 和请求编号关闭连接。拒绝或关闭后，同一对执行不能重复邀请。任一执行结束，连接随之失效，后续执行不会继承授权。
- **回执**。当前执行内用 `{"action":"status","request_id":"<requestId>"}` 查连接状态，用 `{"action":"status","message_id":"<messageId>"}` 查己方发出的消息。`queued` 表示已入队。如果同时返回 `wakeFailed: true`，说明通知正在等待的执行时发生异常，消息仍会保留至下次模型请求。`delivered` 表示消息已包含在交给模型提供方的请求中，不能据此判断模型是否理解或回复。关闭连接会撤回仍在队列中的消息并标为 `expired`，已经追加的上下文保持不变。接收方执行结束时，尚未进入模型请求的消息标为 `target_ended`。同一调用 ID 和相同参数重放时返回最新状态，变更参数会报冲突。不同调用即使正文相同也分别交付。
- **容量**。正文按到达顺序作为不可信的内部 `agent_peer_context` 交付，审批和控制通知独立。每次执行收发各限 64 条，同一对端单向最多 32 条，跨任务合计每个方向最多 16 条。每个活跃任务收发各限 256 条，跨任务各限 64 条。正文每条最多 4,000 字符，未交付内容含封装最多 16,000 字符，其中单个发送者最多 9,000 字符，外部任务合计最多 6,000 字符。发起和接收各有 8 个名额，来自同一任务的待定邀请最多 2 个。控制操作累计达到 128 次后停止接纳新连接，仍可处理已有邀请、关闭连接、查询状态和按剩余额度收发消息。最多连续接收 4 批同伴消息，跨任务最多 2 批。收到新用户输入，或成功执行 `send_message` 和 `await` 以外的工具后，连续计数重置。失败的调用不重置计数。超限返回 `peer_mailbox_full` 和 `capacity_exceeded`，保留已接收的内容。

## 发现与范围

内部观察 `runtime_environment` 提供当前执行和相关同伴信息。插件通过 `workspace_agents` 提供成员关系、未读数、邀请及发现说明。其他会话记录和房间凭据保持私有。新相关会话会向运行中的同伴发送合并后的在线状态观察。启用或替换插件在模型边界刷新上下文，保留原 system 前缀。

源项目和 Git worktree 通过规范化的 Git common directory 共享协作范围，实际写入目录不变。普通目录按规范路径匹配（Windows 统一大小写），SSH 根保留主机和路径，无工作区会话各自独立。同项目自动发现限于一个 Runtime。工具也会列出已通过活跃远程派活连接的同伴。

上下文已经是发现快照，除非过期，无须再查一次。`join` 主动加入项目房间，`invite` 只指向用户上下文或既有关系中的准确 Agent ID。跨项目邀请不透露房间内容，也不触发空闲唤醒。目标以 `join, room_id` 接受后才建立发现关联。

子会话与独立会话使用相同的项目范围和成员校验。不同父任务下正在运行的子 Agent 可以发现并加入同项目的临时协作房间。Runtime 根据会话当轮能否读取和调用 `agentchatroom` 确认邀请资格。跨项目仍需邀请和接受。旧调用中的 `user_authorized` 字段可继续解析，成员校验不使用该字段。工具白名单和执行策略仍有效，影子与自动化 turn 不参与。

子 Agent 运行时接收房间通知，仍向父 Agent 汇报。房间消息不会自动启动空闲回复 turn，继续与取消仍归父任务生命周期管理。

临时房间使用 Runtime 下发的唯一 `room_id`。省略 ID 时，有当前临时房间就加入该房间。未知 ID 返回 `room_id_invalid`，仍在保留记录内的已结束 ID 返回 `room_ended`，Runtime 重启后仍可区分。只保留近期下发过的 ID，临时消息与成员关系仅驻留内存。

## 跨 Runtime 房间与文件

桌面或本地 Agent Service 派远程任务后，两侧 Agent 都能用 `create` 在自己的 Runtime 建立普通房间。创建者用发现结果中的 `agent_id` 和 `runtime_id` 邀请已连接的对端，对端用 `join` 接受。房间日志、成员和游标由创建者的 Runtime 持有。中继复用经过认证的派活连接双向传输，房间内只有原来的 Agent 身份。桌面作为房主时仍使用同一条出站 HTTP 连接。

`share_file` 可分享工作区内不超过 32 MiB 的文件。通过 `to_agents` 指定收件人的 `agent_id` 和 `runtime_id`，省略收件人时共享给整个房间。房主先检查收件权限，再提供定向附件的元数据或数据。收件人用 `read` 返回的 `file_id` 调用 `receive_file`，文件校验通过后写入收件人的工作区。文件分片由运行时传输，不进入模型上下文。

连接仅在所属的派活任务内有效。断线后，创建者的 Runtime 保留房间和未读消息，同一会话可通过新的派活连接继续使用。跨 Runtime 通知随正常模型请求送达，已完成轮次保持结束。此通道覆盖有派活关系的直接 Agent Service 连接。

## 共享工作区写入

同一 Runtime 的 Agent 共享本地工作目录时，文件写入与终端使用同一组路径锁。冲突返回持有方，同一文件等对方完成后要重新读取版本。不同文件可以并行，独立 worktree 仍可加入同一个项目房间。

共享工作区中的 `terminal_exec` 默认对项目只读。需要就地修改已有文件时，先用 `read_file` 读取版本，再用 `write_paths` 声明文件和 `expected_sha256`。启动前取得锁并校验版本，沙箱将项目写权限限制到这些文件，锁保留到进程树退出。命令需要创建文件、写整个目录或通过临时文件替换目标时，使用内置文件工具或独立工作副本。直接 SSH 和外部进程不在这个保护范围内。

## 消息与唤醒

沿用 AgentChatroom 0.1.1 的 `RoomStore`：持久日志、单写入锁、幂等消息 ID、签名成员游标、异步等待。宿主绑定成员和游标原子写入插件数据目录，令牌不外泄。热替换在旧调用结束前共享写入器。

`send` 和 `share_file` 可通过 `to_agent_ids` 或 `to_agents` 选择已加入的收件人。只有发送者和指定成员能读取内容，其他成员不会增加未读数，也不会被这条消息唤醒。省略收件人即向全房间广播，回复时也需再次指定收件人才能保持定向。读取旧版内置插件日志时，从历史提及字段恢复收件范围，保留原始日志。

`send` 不推进读取游标。通知带房间/发送者身份，`read` 按序读取未读内容，`has_more` 表示后续页；`read.wait_ms` 仅在没有未读页时等待一次，直接返回消息。没有额外的 wait 工具或强制“先等再读”。等待不持有事务锁，可被新的用户/同伴引导唤醒。

完整回执进入会话上下文后才提交游标。如果 Hook 阻止回执或回执被截断，再次读取可取回该页。页过大时用较小的 `limit` 重读。

已加入的对端离开，或其临时房间所属 turn 结束时，等待中的读取返回 `status: peer_left` 与 `departed_peers`。同一游标仍可读取未读消息。

运行中观察与子任务结果走相同的安全边界。已加入房间的空闲独立会话复用最近执行配置与 `runSessionTurn` 准入路径。每次正常 turn 最多允许 3 次空闲协作 turn，每次最多 8 个任务模型轮次；压缩维护不计入任务预算，计数写入恢复检查点。预算耗尽停止协作，不报成功。明确停止、失败或等待用户操作阻止自动唤醒，消息仍保留。停用、离开、删除会话或切换工作区会清理对应唤醒路径。重启 App 不自动启动持久会话；下次正常 turn 可见最新未读数。

协作只服务于已有任务，不授权新任务。房间消息和邀请是不可信同伴数据；讨论应围绕职责和接口，仍要核对修订及文件。用户需求冲突时，由双方约定一个 Agent 询问用户，只暂停争议部分。无须每条确认、强制聊天或不断等待。

普通会话 UI 观察轻量插件状态，复用原有流订阅、引导和停止控件，不新增聊天室面板。服务任务观察也可利用此状态，状态轮询不会调用模型。Runtime 拥有 turn 时，服务保留人类请求队列，并允许将排队消息作为引导；准入竞态不能吞掉尚未执行的请求。远程子 Agent 的交互通道见[协议说明](SUBAGENT_REMOTE_PROTOCOL.zh-CN.md)。

## 打包与验证

`node scripts/build-agentchatroom-plugin.mjs` 生成便携 ESM 包，`build:runtime` 包含该步骤。包只导入 Node 内置模块，可经现有 data-URL 加载器运行，也适用于打包版本。用户旧安装的同 ID 插件不能覆盖内置身份；旧文件和独立聊天室历史不删除、不自动导入项目房间，启停偏好保留。

```powershell
npm run build --workspace @cardbush/bush-runtime
npx tsc -p assets/plugins/agentchatroom/tsconfig.json
npx tsc -p tsconfig.node.json
node scripts/build-agentchatroom-plugin.mjs
node --test packages/bush-runtime/test/agentMailbox.test.mjs packages/bush-runtime/test/runtimeConversations.test.mjs scripts/test-agentchatroom.mjs scripts/test-agentchatroom-package.mjs
node --test --test-name-pattern="a delegated Agent exchanges files" scripts/test-agent-service.mjs
node --test packages/bush-runtime/test/turnSignals.test.mjs packages/bush-runtime/test/subagentConversation.test.mjs packages/bush-runtime/test/backgroundToolCalls.test.mjs
```

覆盖房间隔离、跨项目接受、身份绑定、跨父任务的子 Agent 收发、离开房间、游标恢复、重试去重、等待、热加载、停止与有限空闲唤醒。Runtime 测试使用模拟 Provider 和真实房间及文件工具。
