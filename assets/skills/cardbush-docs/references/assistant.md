# 文字 Assistant 与子 Agent

Assistant 持续使用同一个主会话，负责和用户对话、派发及管理任务。主会话处理事件、审批和计划。需要文件、终端、浏览器或其他执行能力时，子 Agent 使用自己的执行会话和宿主工具。

## 联网搜索与桥接

公开网页搜索由支持该能力的模型服务提供。`web_search` 是服务端工具，没有可通过 `get_tool_schema` 加载的本地定义。微信等桥接渠道的文字请求在当前来源唯一、绑定有效、连接在线且权限允许时可以使用这项能力。断线或撤权后，历史消息里的连接信息不再有效。

桥接 Assistant 不直接检索本机插件。`list_subagent_options` 的 `section=tools` 会分别列出 `assistant_available` 和 `child_available`。例如，浏览器操作可能只对获授权的子代理开放。具体调用仍受角色、参数和审批规则限制。

## 内置 CardBush Agent

- 本机 Assistant 和桌面普通会话在授权范围内可直接调用 `mcp__cardbush_management__install_plugin`，[本地安装](plugin-management.md#安装与更新)只需目录或 ZIP 的绝对路径。内置 `builtin.cardbush` 也能安装插件，并支持查询市场、比对版本、卸载及管理桌面外观、资产、主页组件、MCP、托管解释器和 Worker 连接。启用子 Agent 时，`builtin_agents` 提供可派发的角色和 ID，派发以 `clean` 启动。
- 修改本机样式时，在派发任务里写清要调整和要保留的选项。内置角色通过 `read_appearance` 查看当前设置，用 `update_appearance` 只改指定项。区分已保存的材质和当前生效的材质。详见[桌面外观设置](style-management.md#desktop-preferences)。
- 预置角色在子 Agent 注册表中声明工具和允许的 Skill。需要产品说明时，用 `search_plugins` 的 `skill` 模式查找 `cardbush-docs`，用 `read_file` 读取返回的手册和相关参考文档。
- CardBush Agent 启动时直接获得经宿主授权的固定产品工具定义。资产、组件和插件管理、托管解释器、MCP 与 Worker 连接沿用原执行和审批链路。已安装插件提供的业务工具仍由执行原任务的 Agent 调用。
- 需要主动监控时，内置角色只负责接入、检查和排障，回报服务器 ID、连接状态、可核实的事件信息和阻塞原因。由发起任务的本机 Assistant 或桌面普通会话查找事件、[注册值班员工并申请订阅](agent-threads.md#直接唤醒注册型-agent)。内置角色不能充当值班员工，也不能替用户批准订阅。
- 在任务里传递明确的项目、文件、资产版本或组件 ID。宿主沿用当前工作区、工具开关和子 Agent 权限配置。工具审批按现有规则处理，例如模型审批由父 Assistant 负责，宿主要求人工确认时交给用户。插件密钥由私有输入界面处理。
- 派发回执和后台结果沿现有子任务通道返回发起会话。内置 CardBush Agent 完成写入后，结果附带实际工具回执引用，较短的回执正文也会一并返回。普通会话可直接查找和领取资产，项目任务可直接准备解释器和依赖。外部 Webhook 的独立角色使用自己的授权范围。

操作说明见[资产库](asset-library.md)、[主页组件](home-components.md)、[插件管理](plugin-management.md)和 [MCP 管理](mcp-management.md)。

## 派发与继续

- `subagent` 每次派发一项独立任务。独立任务可以并行。有依赖的团队工作使用 [Team](bush-it.md)。
- `list_subagent_options` 的 `registered_agents` 同时列出本地和插件 Agent。详情、派发和 Team 节点使用同一个 `agent_id`，例如 `plugin:qa:reviewer`。展示时直接使用目录或详情返回的 Markdown `reference`。插件 Agent 由所属插件维护。
- `fork` 仅在首次派发时继承当时的父会话快照。后续父会话消息不会自动同步到子线程。通过 `agent_id` 选用已保存的 Agent 配置，以及临时 `clean` 和远程派发，都使用各自的设置和明确交接的任务信息。
- 本地第一层子 Agent 可通过 `request_subagent` 申请第二层协助，支持 `fork` 和 `clean`。派发前由直接父 Agent 审批，这次批准只覆盖指定子任务。第二层不能再次派发，同一根轮次最多同时运行两个第二层任务、累计启动四个。Team 节点的依赖和交付仍由 Team 管理。
- `fork` 在内存中共享不可变的消息截点，只为本分支新增的消息分配副本。模型请求按截点和增量还原上下文，子会话的后续消息独立保存。
- 同一轮有多条可归属的用户消息时，新建 `subagent` 或运行 Team 用宿主给出的 `origin_message_id` 填写 `origin_message_ids`，选择实际属于该任务的消息。
- 本地子线程可用 `send_message` 的 `list` 查看同伴。向 `canMessage: true` 的目标发送 `target`（agentId）、`target_execution_id`（executionId）及 `message`。跨任务先用 `request` 发送无正文邀请，接收方在 `runtime_environment.sections.agents.requests` 中按 `request_id` 自行 `accept` 或 `reject`，也可提前 `allow` 指定执行。连接限双方本次执行，`close` 可关闭。`status` 按 `message_id` 或 `request_id` 查询，`queued` 表示入队，`delivered` 表示进入模型请求。直发不会唤醒空闲线程。群组协作、跨 Runtime 通信、文件和持久记录使用 AgentChatroom。房间内定向发送及回复都要指定收件人，省略时全房间可见。
- 用原来的 `task_id` 补充同一任务。默认对运行中的任务立即引导，对已结束的任务沿用原子会话继续。正在运行的工具可先完成再接收引导。仅在希望另排一轮时使用 `queue`。这里的 `queue` 是子任务的投递方式，与普通会话输入的引导设置是两件事。

### 恢复已结束的线程

在父会话的工作摘要中打开线程。「继续执行」向原父会话发送请求。「更多执行方式」中的两个选项会把请求追加到父会话草稿，补充当前目标、工作目录和需要沿用的产物后发送。Team 成员随 [Team 运行](bush-it.md) 一起恢复。

- **继续执行**。用 `subagent` 的 `task_id` 和 `prompt`，省略 `recovery_mode` 或设为 `resume`。原会话和历史保留，显式指定的旧模型或配置失效时可能无法继续。
- **重新接续**。用原 `task_id`、新 `prompt` 和 `recovery_mode: "rebase"`。返回新的线程与任务 ID，`recoveredFromTaskId` 记录来源。父 Agent 可以通过 `tasks` 查看原交付，把选定的内容写入新任务。旧消息、旧授权和父对话快照不会自动复制。
- **重新开始**。用原 `task_id`、新 `prompt` 和 `recovery_mode: "restart"`。新线程独立执行，不继承旧对话或结果。工作区现有文件仍在。

左上角任务窗口按线程统计。通过「重新接续」或「重新开始」替换的旧线程收进「执行历史」，仍可打开原记录。独立派发的同名线程分别显示。仅为展示记录的替换关系不延续旧授权或消息通道。

两种新开方式使用当前工作区和权限。注册角色及插件按当前可用配置解析，临时角色按新任务说明运行，远端身份必须与原连接一致。新开时不能混用 `delivery` 或 `response`。只允许原父会话操作已结束的独立线程，运行中的线程仍使用引导、排队或停止。

## 回执与汇报

- 回复里提到已保存的 Team 或注册 Agent 时，直接使用工具回执的 `reference` 原文作为 Markdown 链接，不加代码围栏。保存、查看定义和列举定义时都能取得链接，内置 CardBush 也适用。点击只查看当前配置，不会运行。不要用文件路径、任务 ID 或运行 ID 拼链接。

- 派发接受、开始、完成、失败和停止是不同状态。派发回执已经给出任务 ID 和状态，可以直接回复。回复依赖后台结果时，将所有待完成任务的 ID 一次传给 `wait`，Team 使用 `run_id`。所选任务全部结束、收到新消息或需要决策时，回执给出 `wake_reason`、各任务的状态和送达方式。`tasks inspect` 可读详细进度或已保存的结果。订阅的结果由 Runtime 单独送达。普通会话和 Assistant 都能由标记为 `automatic` 的子代理或 Team 完成结果唤醒。串行步骤需要等工具完成或到期时，直接使用原工具支持的等待或超时。
- 同一任务的结果可以在主会话执行工具时随回执进入当前轮。需要另一次汇报时，Runtime 提供原任务相关的用户输入和已经发表的回复，最终更新仍追加到同一个主会话。其他任务的新消息不会被拿来替代原任务输入。
- 用户可以先收到真实的阶段进度，再收到后来完成的结果。对已有阶段结果的继续或更正，接上当时的对话。汇报失败的重试只恢复对应的汇报，不重新派发已经执行过的任务。
- `wait` 由当前会话的工具权限决定。语音入口和通知流程见[语音与 Assistant](voice-assistant.md)。

## 主动事件与订阅

本机 Assistant 和桌面普通会话都可以[管理 MCP Events](agent-threads.md#桌面-mcp-接入)。需要保留对话时续接已授权的本地 Clean 子线程，只有声明了结果接收工具的服务才能自动收到其最终回复。每次独立处理可直接唤醒注册员工。需要固定依赖或主管复核时再选用 [Team 或岗位](agent-threads.md#team-与岗位)。注册员工和 Team 的交付正文保留在本机。定时和条件触发见[主动事件的执行目标](automations.md#主动事件的执行目标)。

仅通知本机 Assistant 时选择[通知目标](agent-threads.md#只通知-assistant)。普通会话使用 `target=conversation` 在当前项目独立执行。单条规则按 `route_id` 和最新 `expected_revision` 管理。仅传 `service.id` 撤销会移除当前授权范围内该来源的全部规则。用户批准的订阅可在桌面重启后恢复，普通插件仍按需加载。

## 外部服务直接调用角色

外部服务可用独立子代理 Webhook 启动和续接专用文本角色。先由本机用户在桌面新建角色连接，再用该连接的接收地址和令牌提交消息。会话按连接、外部对话和发送者隔离，结果由 Webhook 返回原服务。 [角色配置](webhook-setup.md#独立子代理接入外部服务) · [HTTP 接口](webhook-http.md#2-独立子代理的会话和回执)

如果调用方向是让 CardBush 把子任务派给外部执行服务，由父 Agent 通过已注册的[远程 worker](remote-workers.md)分配任务。
