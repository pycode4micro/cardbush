# 当前架构

[English](ARCHITECTURE.en.md) · [简体中文](ARCHITECTURE.md)

本页描述当前源码，安装包可能尚未包含全部更新。历史迁移记录和分析报告不代替这里的运行边界；部署步骤见 [Agent 服务](AGENT_SERVICES.md)，发布步骤见[跨平台发布](CROSS_PLATFORM_RELEASE.zh-CN.md)。

## 执行方式

| 方式 | Agent 循环与模型请求 | 文件／命令执行位置 | 生命周期 |
| --- | --- | --- | --- |
| 本地会话 | 桌面托管的 Runtime | 本机工作区，或工具显式选择的已授权环境 | 随桌面应用运行 |
| 本机 CLI | 本机私有 Runtime，多窗口共享宿主 | 当前目录或已绑定工作区 | 独立于桌面 App，会话数据不合并 |
| SSH 项目 | 仍由桌面 Runtime 执行 | 通过 SSH/SFTP 访问所选远端目录；`environment: local` 仍指本机 | 桌面拥有连接和已知终端；断线不自动重放命令 |
| 独立 Agent 服务 | 服务器自己的 Runtime、模型配置和凭据 | Agent 主机及其可用工具环境 | 独立 Node.js 服务；桌面断开不停止已接收任务 |

SSH 项目无需远端 CardBush 服务。通过 SSH 接入独立 Agent 则是将 HTTP 请求和事件流交给 SSH 通道，连接远端回环地址的 Agent 服务；桌面不再建立本地监听转发端口。这两种方式可以共用保存的 SSH 连接，但不共用任务或配置所有权。

## 共享核心与宿主

本地执行实例统一登记到环境感知的 `agents` 项。父 Agent、Assistant、Shadow、子 Agent、Team、自动化及内部任务共享执行事实；运行调度、环境聚合、协作消息各自保留职责。接口、状态范围和增量上下文规则见 [Runtime 环境与 Agent 生命周期](RUNTIME_ENVIRONMENT.md)。

```mermaid
flowchart TD
  UI[本地对话、输入框、预览和设置组件] --> Adapter[本地后端与子任务检查适配]
  Adapter --> IPC[桌面 IPC]
  Runtime --> Delegate[注册子 Agent / Team]
  Delegate --> HTTP[worker HTTP API / SSH 通道]
  IPC --> Desktop[Electron 主进程与 Product Host]
  HTTP --> Service[独立 Node.js Agent 服务与 Product Host]
  Desktop --> Utility[Electron utility process]
  Service --> Worker[Node.js Worker]
  Utility --> Runtime[共享 Runtime / Product Agent / Provider / MCP]
  Worker --> Runtime
```

图中的共享核心表示使用同一套代码，每个宿主仍拥有独立的运行时状态。

桌面启动、重试和退出共用资源释放逻辑。失败的启动保留原始错误，各资源的关闭错误单独记录。退出先停止新请求并让 Product Host 收尾，Agent 连接和账号服务释放后再关闭 SSH 与插件网络。

| 模块 | 职责与边界 |
| --- | --- |
| `packages/bush-protocol` | 命令、事件、会话和工具类型及校验；宿主与界面共享协议 |
| `packages/bush-runtime` | Agent 循环、回合状态、执行历史、权限、上下文维护和内置工具 |
| `packages/bush-product-agent` | 产品指令、用户时间快照、模型参数与回合请求构造；本地和远端共用 |
| `packages/cardbush-product-host` | 模型、插件、MCP、沙盒、维护等产品命令及配置存储；具体能力由宿主注入 |
| `packages/bush-provider-openai` | 按模型配置选择 Responses、Chat Completions 或 Anthropic Messages；请求投影、流式归一化、工具回放与供应商差异处理 |
| `packages/bush-mcp-client` | MCP 连接及工具／资源调用 |
| `packages/bush-runtime-electron` | 类型化 Runtime 客户端与传输适配；名称包含 Electron，但 Node Agent 也复用其协议实现 |
| `packages/cardbush-platform` | 系统能力、Shell 与原生程序解析；浏览器安全类型和 Node 实现分别导出 |
| `electron/runtimeHostController.mts`、`electron/runtimeHostWorker.mts` | 桌面 Runtime 生命周期与共享 worker 入口 |
| `electron/agentServiceCli.mts`、`electron/agentService.mts`、`electron/agentRuntimeHost.mts` | 独立服务入口、HTTP/队列管理和 Node Worker 宿主；运行时不启动 Electron |
| `electron/productHostController.mts` | 将共享产品命令接到当前宿主的设置、插件与维护实现 |
| `packages/bush-runtime/src/assistantConversation.ts`、`conversationJournal.ts` | 个人助手的持续交流、独立日志、受限工具及后台完成反馈 |
| `electron/realtimeVoiceService.ts`、`src/features/voice` | 实时 Provider 接入、应用级通话归属、音频和上下文衔接 |
| `src` | React 界面、会话状态消费、页面历史及本地／远端后端适配 |

不要因服务文件位于 `electron/` 就推断服务依赖桌面进程；以入口的实际依赖和宿主实现为准。反过来，也不能将完整桌面安装包当作 Agent 服务器发行物。

`RuntimeCacheMaintenance` 管理维护操作的互斥、空闲回收定时器和取消信号。`InMemoryRuntimeHost` 根据会话、子任务和插件活动判断是否能进入维护，并由各存储模块判断数据是否仍有引用。单会话删除先取得维护锁再读取影响范围。普通命令可中断空闲回收，退出时一起停止定时器和当前回收。

`RuntimeExtensions` 持有原生插件的注册、启停、替换和命令分发。Runtime 宿主提供会话、环境和工具接口。替换后由新实例发布工具和会话通知，旧实例等已接收的调用与环境读取结束再清理。安装包替换或卸载等待对应插件的异步清理结束，等待取消时已接收的操作继续持有原来的生命周期。

## 外部服务与任务归属

| 入口 | 职责 | 执行边界 |
| --- | --- | --- |
| MCP 订阅 | MCP Events 推送或轮询、资源收件箱 | 按批准的路由唤醒本地目标。仅显式配置的接收工具能收到子线程最终回复。Assistant 回复留在本地 |
| HTTP / STDIO | 令牌检查、已绑定线程的文本投递和按游标读取 | 复用已有子线程，服务无法管理实例 |
| 角色 Webhook | 适配器提供隔离身份和策略，`agent-thread-client` 负责续接、观察和撤销 | 同一角色沿用自己的会话，按父会话和回合查找任务 |
| Remote Worker | 在另一 Runtime 执行并提供执行观察 | 保留 Worker 的授权和执行协议 |

本地 Assistant 通过 `assistant_event` 发现、订阅和撤销服务事件。定时调度与外部连接分别管理。MCP 客户端协商 [Events](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx) 能力，校验订阅参数和事件数据，按路由顺序确认交付后推进游标。心跳不能跳过等待回执的事件。离线补发取决于服务端的历史保留和游标支持。资源订阅沿用原有的刷新与确认流程。

`AgentThreadService` 管理绑定，`AgentThreadTurns` 按子会话串行处理 MCP 和文本入口的接纳，并在实际启动时复核授权。不同子会话可并发。执行结果只取自 `SubagentTaskStore`，等待者按父会话和任务 ID 注册。角色 Webhook 通过有期限的任务等待替代每 250 毫秒一次的跨进程查询。撤销等待和停止执行有不同的语义。

`AgentThreadStore` 在 `agent-threads/services.sqlite` 保存授权与消息身份。旧 `services.json` 仅在初始化时事务导入，保留原件，后续写入只更新数据库。服务、线程和消息 ID 共同标识一次投递，同一身份换正文会被拒绝。HTTP 和 STDIO 首次重新接入时恢复尚未提交的队列。MCP 收件箱由服务维护。已提交却找不到执行记录的请求返回 `outcome_unknown`，不会自动重跑。确认交付后只保留识别重发所需的记录直至撤权。备份运行中的数据库需要包含 WAL 中的已提交数据。

插件后台确认和激活记录共用 `SessionIdSetStore`，沿用原有文件名与 JSON 数组格式。它和附件、MCP 应用上下文、观察记录都通过 `KeyedSerialQueue` 串行更新同一对象，完成后释放队列。该队列只协调同一进程内的写入。Runtime 和 Electron Worker 通过 `RuntimeShutdown` 共享同一次关闭请求，逐项释放并汇总失败。

### Assistant 如何接收任务结果

`AssistantTaskMonitor` 按父会话与任务 ID 等待当前 Runtime 启动的子任务。恢复的 Worker 和只能读取快照的适配器需要定期刷新。每次刷新前再次检查哪些任务还需要查询。重置或关闭时取消等待，上一代的回调无法触发新会话。

`AssistantResultBatch` 在一次回复内按原始消息 ID 选取结果，先写入任务通知，再把结果引用和模型上下文一起提交，最后确认交付。如果上下文写入失败，通知可在下一轮重新接管。实时回执和恢复记录通过 `TaskResultDelivery` 确认相同的执行批次，旧批次的回执不能结束新批次的监听。资源清理错误单独上报，避免阻塞下一轮对话。

`runtimeExecutionQueries.ts` 在同一张表中声明并处理工具执行、来源与文件引用、事件回放、压缩记录和子任务查询。宿主保留缓存维护、取消和扩展命令的处理顺序。关闭宿主会中断等待中的查询，查询超时或取消本身不会停止子任务。

### 增量上下文压缩的失败恢复

`IncrementalCheckpoint` 按来源记录模型提交和工具回执。连续两次没有取得进展，且第二次遇到 JSON 损坏、摘要超长或输出截断时，`ContextCompactionTransaction` 可以启动一次分片恢复。隔离模式只拆当前来源，按序列化大小选择完整消息组之间的边界。并行工具调用、推理记录和对应结果必须留在同一组。无法再拆的单元沿用原有失败上限。

原始消息和失败回执保留在恢复日志里。分片请求不再携带之前被拒的长草稿。模型分别提交分片摘要，再根据真实回执合并。只有全部来源通过校验、后续请求能装入上下文窗口时，Runtime 才提交检查点。单份摘要上限仍为 6,000 字符。恢复最多使用九次模型请求，包含触发分片的两次失败。已发出但未收到结果的请求也计入预算。

重启时按日志顺序恢复请求计数和待处理分片。每次拆分都必须按原顺序完整覆盖当时的待处理范围，包括因输入预算再次拆分的情况。Runtime 逐条核对工具调用、分片归属、消息范围和模型实际提交的摘要，拒绝将错配的分片回执当作整段结果。

### Assistant 请求和工作区操作

每轮模型调用前，`AssistantConversation` 先接收追加输入和任务结果，再把当前请求及工具交给 `assistantRoundContext.ts`。主会话按历史顺序组装消息，每次重试重新读取桥接状态。后台汇报只读取原任务说明、该任务的回执和本轮事实。上下文压缩以完整交互为单位，保留当前输入和最近两组交互。取消会阻止继续读取其他来源或提交新的模型请求。

`RuntimeWorkspaceAdmissions` 统一管理进入执行前的会话计数、工具记录保护和工作区操作。切换工作区时检查当前会话及子任务，在重新绑定前响应取消。绑定成功后继续提交匹配的会话元数据。删除普通会话会同时保护父工作流，关闭临时影子会话只影响自身和后代。`workspaceSessionScope` 对元数据建立索引，并通过任务记录补齐尚未落盘的子会话关系。任务记录只表示关联，阻塞取决于实际进入执行或正在运行的回合。

这两条路径原先分别内嵌在模型循环和 Runtime 宿主中。命令入口、取消信号和持久化格式保持不变。旧的工作区计数器及重复的范围扫描已由同一处准入检查取代。`assistantRoundContext.test.mjs`、`workspaceSwitch.test.mjs` 和 `cacheMaintenance.test.mjs` 覆盖重试隔离、取消、延迟回执、临时影子会话和并发操作。

### 模型用量与断网恢复

桌面端在 `modelProviderBinding.mts` 组装 SDK、用量观察器和 `ModelNetwork`。`modelRoute.mts` 解析有效出口并生成隔离标识，`ModelNetwork` 将每条流绑定到对应出口。更换代理后，等待者重新解析路由，已发出的请求保留原出口。路由解析失败时继续交给 SDK 返回结构化错误，禁止静默直连。

`modelFailurePolicy.ts` 统一决定故障是否可重试及其影响范围。`runtimeRetry.ts` 同时为单次请求和共享探测计算退避时间。同一 Runtime 内，连接故障按目的站和网络出口共享退避，服务故障按端点隔离，限流按账户和模型隔离。`ModelBackoff` 只协调下一次发送时间。运行时原有请求循环仍决定是否重试。恢复时放行一个等待中的真实请求，收到有效内容或完成事件后，其余请求错开发出。预检不会占用恢复机会，等待不会触发额外生成或工具重放。

`usageRecordingProvider` 给每次生成流分配独立标识。`UsageLedger.record` 在写事务内读取同一条流的上一份记录，合并部分回执后统一计价并提交。未提供的字段保持原值，显式零值会覆盖原计数。身份冲突时整笔回滚。原账本 `requests` 保留收到的用量，`usage_details` 保存任务、来源、尝试次数、结局和估价，旧版本记录缺少来源时保留未计价状态。设置页的费用估算只覆盖明确支持的 API 费率。价格、缓存写入与网页搜索分别参照 [模型费率](https://developers.openai.com/api/docs/models/gpt-6.3-astra)、[缓存说明](https://developers.openai.com/api/docs/guides/prompt-caching) 和 [工具价格](https://developers.openai.com/api/docs/pricing)。更新费率时保留历史估值及版本，避免追溯覆盖。统计失败不得引发重发。

- 同一种计价规则下新增模型或调整价格，只需在 `electron/usageTariffs.ts` 登记费率。每次调价追加新版本，指定唯一的 `id` 和 UTC 生效时间 `startsAt`，保留先前的条目。每档价格从 `minInput` 起生效，单价以纳美元计。
- `usageCosts.ts` 只计算单条用量的价格范围，优先采用账本已经记录的版本。新增服务的认证来源由绑定层识别，供应商返回的计数由对应适配器提取，不能把自定义网关归入官方费率。
- `usageStatistics.ts` 只读取已保存的结果。桌面主进程、预加载和设置页共用 `usageTypes.ts` 的数据契约。设置页和传输模块都不直接依赖 SQLite。

### 进程状态与历史前缀

`RuntimeEnvironment` 对外提供完整快照。模型历史中的 `processBaseV1` 标识当前会话和回合的完整进程列表，`processDeltaV1` 只表示相对于这份列表的累计增删改。最后一份变化覆盖之前的变化，空变化表示回到基线。`processObservation.ts` 的纯函数依据当前观察和保留的同会话历史，返回沿用常规分区、保持不变、刷新基线或发送变化四种结果之一。`runtimeEnvironment.ts` 负责追加消息。稳定序列化由 `environmentEncoding.ts` 统一处理。每连续四份变化后在下次变更时刷新完整列表。历史不完整、顺序或身份异常、变化更长时也刷新全量。未声明该格式的旧快照继续整段更新。该机制不改变上下文压缩策略和已有消息。

`npm run test:architecture` 和完整发布回归都会运行 `test-model-runtime-boundaries.mjs`，检查计费、传输和进程投影的依赖边界。`npm run test:release` 在运行时测试后还会运行网络和账本单测，包括关闭 UI 回归时。`processObservation.test.mjs` 校验逐轮请求前缀与可还原性，`test-model-network.mjs` 使用隔离时钟和本地传输测试故障恢复，`test-usage-ledger.mjs` 覆盖账本兼容性、估价区间、部分回执和取消。

## 工作区构建与回归

根清单的 `runtimeWorkspaces` 列出随应用构建的包。`scripts/lib/runtime-workspaces.mjs` 根据各包声明的依赖排序，构建、桌面启动检查、Agent 与 npm 打包、日常回归和发布回归共用这份清单。新增包时登记目录、声明直接依赖、提供公开入口和测试。独立发布的插件仍由其自身构建流程管理。

- `npm run test:architecture` 检查依赖声明、循环依赖、跨包私有路径、构建产物、渲染入口和测试发现。
- `npm run test:runtime` 构建一次后运行各工作区测试。Windows 沙箱的作用域测试单独执行，因为同一账户的其他写入会使其授权缓存失效。
- `npm run build` 后，桌面启动检查还核对语言包、提示词、模板、内置聊天室插件及构建脚本。原生进程宿主在探测成功后才发布清单，短暂文件锁只重试原子替换。

## 窗口与加载边界

`src/main.tsx` 先确定窗口角色，再加载主工作区、桌面伴随窗口或影子会话；加载失败保留重试入口。窗口共享展示组件，不共享主工作区 Hook 的状态所有权。伴随窗口的最新状态由 preload 保留一份，延迟加载后订阅仍能收到首次状态。

Office 与 3D 预览使用独立 HTML 入口。Vite 的命名分组按实际入口依赖拆分，不能因为共用预加载辅助函数就让预览加载会话代码。协议包默认提供 ESM；语音主进程所需的 CommonJS 子入口从同一份源码生成，避免浏览器同时加载两套校验库，或文字与语音的工具参数发生偏差。

执行详情入口只负责选择面板：只读回合历史与可继续交流的子代理会话各自延迟加载，查看历史不初始化子代理适配器。交互场景和远端桌面也在打开时加载；加载失败可在对应面板重试，不重载会话。共享输入框、消息列表及会话状态仍复用同一份实现。

`modelPreviewMain.ts` 负责读取、取消转换和显示进度／错误；取得并校验 Blender 场景后才加载 `features/modelPreview/sceneView.ts`。后者拥有 glTF 解析、WebGL 视图与释放逻辑，关闭／重试仍会取消转换并释放图形资源。Three.js 核心与 WebGL 渲染器、表格编解码库按库职责独立缓存，保持在实际预览的加载边界之后；不按任意字节大小切碎模块，也不提高告警阈值。

`npm run test:renderer-boundaries` 检查生产构建的静态依赖闭包，而非只检查文件名：预览不加载会话，伴随窗口不加载主工作区，影子窗口不加载 `useCardbushChat`，浏览器不重复加载 CommonJS Zod。主工作区不能提前加载执行详情、交互场景或远端桌面的实现；3D 加载／错误界面不能提前加载 Three.js。该检查也限制单个代码块不超过现有的 500 kB 告警线，并进入发布测试。构建大小不代表运行内存；第三方引擎拆分后总功能及其所需代码仍保留。

Web 登录页在账号验证成功后加载工作区，组织管理在用户打开入口时加载。模块加载失败时可从当前页面重试。发布测试检查这两个加载边界和 500 kB 单块限制，并报告各入口的静态依赖总大小。

原生 `<dialog>` 的 `cancel` / `close` 统一经 `dialogEventHandler` 判断事件归属；文件选择器取消和子弹窗事件不能关闭父弹窗。新增弹窗同样受契约检查和嵌套弹窗的 Electron 回归测试约束。

组件、创作、协作和插件由各自的页面入口按需加载。`FeaturePanel` 持有共用标题栏、加载状态和页面映射，`feature-surface.css` 只管理共用外壳。技能通过插件工作区进入，子 Agent 通过任务详情和注册界面进入，团队工作流通过协作工作区保存，终端执行通过 Runtime 工具和 SSH 能力完成。核对页面映射、样式引用及 preload / IPC 调用方后，移除了旧面板、对应样式和闲置的桌面终端／工作流通道。工作流文件、Runtime 工具和发布协议仍由各自入口读取。

主页组件库集中管理 IPC、SQLite 生命周期和文件变动订阅。工作区窗口可读取与编辑完整库，伴随窗口只能读取供助手引用的组件 ID 和标题。日历导入 Worker 返回错误键与字段信息，Electron 主进程按当前 App 语言生成提示。浏览器菜单与桌面通知也使用同一套语言包。

## 对话、设置和事实来源

本地对话复用 `useCardbushChat`、`ChatPanel` 和 Runtime 事件消费规则。独立 Agents 聊天入口已取消，远程服务通过注册子 Agent / Team 派发；子任务检查保留必要的宿主适配。`conversationHost.ts` 的文件、附件和工具详情接口依据原任务所属宿主读取，不把远端路径当成本地路径。

- 服务先持久化收到的消息，再确认接收并交给队列执行。输入框按接收结果清理对应草稿；后来的草稿不应被前一轮完成事件清掉。
- 同一会话顺序执行，不同会话独立运行。发送请求 ID 用于去重；网络重试保留 ID 与内容，不能改成新的任务提交。
- SSE / NDJSON 事件带序号；重连补读与发送相互独立。取消订阅不等于取消任务，停止任务必须走显式停止操作。
- 工具开始、完成、失败以实际 Runtime 事件为准。简短的显示标题只是说明，不是执行事实；历史结果和归档 locator 不代表新执行。
- 页面前进后退保存访问位置，不保存凭据、草稿或执行结果。后台流式更新不产生新页面历史。
- 页面内的「返回市场／返回管理」按当前应用路由和视图层级定位父页面，不调用无条件的全局后退；历史已淘汰时仍在当前路由返回父页面。窗口前进后退继续按访问顺序工作。

设置页面管理当前宿主的 Product Host；远程 worker 的配置由其独立管理，不随连接自动同步。主题、语言、字体等属于界面偏好。能力必须按目标声明协商，旧服务不应收到未经支持的新字段。

桌面读取模型目录时随快照取得 `revision`，保存整份目录时提交 `expectedRevision`。Product Host 在配置文件锁内比较版本，成功写入或修改单个模型的思考强度都产生新版本。遇到冲突，桌面载入宿主快照，取消基于旧版本排队的保存。已发布的无版本命令及 Web 托管实例的权威配置下发继续使用原接口。

模型连接使用明确的 `apiProtocol` 和自定义请求头。Provider binding 按协议和连接参数生成不可变修订；对话 ID 在每次请求时注入头部，避免并发会话互相覆盖。新增协议仍消费统一 `ModelRequest` 并产出 `ModelEvent`，不另建 Agent 循环。配置界面和传输约定见[模型接入](MODEL_CONNECTIONS.md)。

`ModelProviderRegistry` 只选择请求适配器。Responses、Chat Completions、Messages 分别投影消息与解析流，公共输入处理和工具身份映射不依赖任何具体协议。适配器不能执行工具、修改权威历史或决定下一轮；`executeModelRound` 汇总统一事件，`InMemoryRuntimeHost` 处理执行、权限、重试、停止、压缩和恢复。供应商签名思考等数据以不透明 replay 携带，不能成为另一套 loop 状态。

## 个人助手与应用级语音

个人助手采用固定的 `personal-assistant` 会话身份。`ConversationJournal` 追加页面内容、内部转写、任务回执和摘要，与普通执行会话的 `SessionStore` / Turn 日志分开；语音追加不占用正在执行的文字 Turn 序号。条目以消息 ID 幂等追加，重置增加上下文代次，旧通话与旧请求不能迟到写入新上下文。界面按显式的 `source` 和 `visibility` 显示记录，不解析正文推断是否该展示。

助手文字交流通过 `AssistantConversation` 与公共模型轮接入所选模型，提供派发、即时状态、主子消息和分页读取。文字最终回复直接进入会话，助手通话另提供 `page_write` 保存书面内容。执行任务由 `RealtimeAgentDispatcher` 接到既有子 Agent 调度、工具注册表、权限和持久化执行循环；交流父会话不会直接运行文件或终端工具。任务完成通过真实状态异步反馈。工作摘要汇总线程和 Team 运行，产出沿用文件预览，已记录的文件更改沿用变更审查。摘要专用的二级抽屉及注册列表已移除；会话执行卡与协作流程仍提供相应详情。

`AssistantManagement` 为文字及转写后模型链路增加六个直接管理工具：`schedule_task`、`scheduled_results`、`search_plugins`、`list_plugin_commands`、`assistant_event`、`update_task_plan`。声明和执行都取白名单与父请求实际能力的交集；目录查询使用父请求完整工具范围，但不暴露通用执行网关。调用复用 `ToolExecutionCoordinator`、插件 Hook、权限 grants 和 `ToolExecutionStore`；管理调用在同轮串行执行。定时配置保存完整父执行设置，复用原调度器；总体计划使用原 `CoordinationStore`，重置通过 `plan_cleared` 事件持久清除。日志读取快照附带计划及待处理权限；界面复用工作摘要和审批卡，答案回到同一权限 broker。没有新增子 Agent 类型、调度系统或独立权限规则。

assistant 的输入框和请求准备都读取 `personal-assistant` 的模型选择，思考强度也按该模型配置读取和保存，不借用当前普通会话的输入框状态。默认 fork 子代理首次派发及完成后的续派均按当前父请求重新继承模型、连接绑定、思考强度和 token 额度，保留子会话身份、历史、指令及权限限制，并保存最新执行配置供界面展示和后续恢复。运行中的引导不切换正在执行的模型；显式 clean 配置仍独立保存。通话继续使用独立的语音模型。

交流和语音采集属于桌面。assistant 不再选择远程直连主机，而是使用本地注册子 Agent 和 Team 装配远端 worker。角色修订、服务身份和任务归属固定；续做回到原宿主。文件提供需显式传输，派发不复制父历史或 OAuth/模型凭据。

`applicationVoiceSession` 持有通话的麦克风、播放、归属和执行桥。导航、设置页和最小化不重定向通话；控件在所属输入框与浮动胶囊间切换。录音则绑定可见页面，离开后释放采集并取消未提交转写。挂断与取消任务分开，本地执行依赖桌面生命周期，独立服务继续拥有已接收的任务。

语音 Provider 与文字 Provider 使用不同连接配置。`realtimeVoiceProvider.ts` 归一化音频、上下文、工具回执和控制事件；服务层负责调用去重、背压、恢复与空隙通知。实时通话维护使用所选文字模型的独立压缩请求，冻结范围后保存摘要，确认远端新历史后再替换旧上下文；无法确认时重建连接，不重放执行工具。用于语音恢复的 `voice-history` 转写和摘要由系统安全存储加密，会话日志另按 JSONL 保存；原始通话音频不归档。这些会话摘要与跨会话习惯记忆分开。

用户操作、主机边界与重置范围见[个人助手](PERSONAL_ASSISTANT.md)，协议和上下文维护见[实时通话](REALTIME_VOICE.md)，原有识别／Agent／朗读模式见[本地语音](LOCAL_VOICE_MODELS.md)。

Windows 语音助手用稳定的错误键报告失败。语音 IPC 使用当前应用语言渲染错误。模型安装状态在每次读取时翻译安装错误和来源标题，实时通话状态则在发送时翻译。语音配置、历史记录和模型指令继续使用各自的存储与协议。

## 插件、应用中心与引用

插件提供技能、MCP 工具或运行时扩展，各宿主独立管理安装、配置、启用和更新。worker 连接不复制插件或配置；依赖与账户登录态由目标自行准备。远端不能提供本机浏览器授权弹窗或加载桌面 renderer。见 [Agent 服务](AGENT_SERVICES.md)。

应用中心是可操作页面和快捷入口目录：内置页面、用户添加的应用／网址，以及插件明确声明的 `cardbush.applications`。普通 `.app.json` MCP 连接不是应用页面，仍由插件设置管理。

`@` 应用引用只为当前用户消息提供名称、类型和入口信息；不安装工具、不授予权限、不证明应用已经执行。由 MCP 工具结果生成的交互页面通过真实结果的 App 引用打开，不应在运行循环中自行弹出。详见[应用中心约定](../assets/skills/cardbush-docs/references/app-center.md)与[插件兼容性](PLUGIN_COMPATIBILITY.md)。

引用身份与资源地址分开解析。Markdown 链接与媒体嵌入共用 `MarkdownReference`：Source 始终是来源注释，File Memo 先解析文件记录，App 与 `@` 引用保留各自入口。即使模型把 Source 写成图片语法，也只显示来源注释；不能把引用 ID 当作文件名，或猜测它是图片、音频或视频。

新依据使用 Markdown 脚注渲染为卡片。历史短编号（如 `[21]`）的完整引用保存在原始回执中。界面向当前宿主批量查询，只有同一会话中本回合成功创建、或由 `read_source_memos` 明确读取的来源记录才能绑定完整引用身份；分页读取只绑定实际返回的记录。未知编号保持原文，代码、转义文本、已有链接和用户消息不自动转换。查询只读已保存记录，不调用模型、不读取证据文件，也不改写历史消息；缓存按宿主和回合隔离。

最终回复的文件链接和完整 Source 链接共用一次纠正额度。Source 校验只检查持久化身份，不猜测或修补校验码；文件链接继续验证实际交付文件。纠正以新消息追加，保留已有执行和模型前缀，不重新执行已完成的操作。

终端工具的调用生命周期与命令退出结果分开保存。工具正常返回仍是 `returned`，进程的失败、停止或退出状态另行投影到轻量历史摘要与界面。长输出通过工具自己的 `projectModelResult` 按最终共享额度生成预览，保留退出状态，优先分配错误和标准错误的末尾，再保留标准输出的首尾；原始结果和完整文本仍可通过归档定位器读取。后台完成通知复用相同投影，不因非零退出码自动重跑命令。

图片、音视频、文件附件与预览共用 `localPaths` 的资源地址分类。本地文件、SSH 文件、网络地址及内联数据各走对应通道；相对文件必须先结合已知工作区解析，未知协议显示不可用。Electron 文件读取与预览接口再通过 `localResourcePath` 验证绝对路径，禁止把引用 ID、网页地址或预览路由拼接到进程工作目录后读取。错误展示不改写历史消息，也不触发模型重试。

工具结果中的文件产物只作为记录和本轮「产物」菜单的数据，不在思考区下方自动插入文件卡片或音视频播放器。正文主动提供的文件、图片、音视频和 App 引用按原位置显示；执行记录中的图片查看入口、子 Agent 状态和任务计划保留。

会话中的正文图片使用半宽预览并限制高度；相邻的纯图片段落或连续图片路径使用左侧主图、右侧缩略图的固定尺寸相册，文字和音视频会分隔图片组。分组发生在 Markdown 解析之后，不重写消息内容；相册复用原引用组件已经解析的图片地址，文件 Memo 仍按会话和轮次解析，远端图片主图与缩略图共用一次读取。切换图片只滚动缩略图栏，不改变会话阅读位置；点击主图沿用原图查看入口。

会话视口改变宽度或高度时，布局恢复与滚动跟随分开处理：跟随最新内容时保留底部，阅读历史时保留文字位置或图片中的相对位置。浏览器面板开关、拖动分栏和窗口缩放引起的滚动不视为用户主动滚动；后续用户滚动会更新阅读锚点。

会话压缩与个性化记忆分开。普通 loop 优先从工具名称、reason、真实执行结果和终轮回复形成可验证的执行交接；必要失败和未完成状态保留，模型压缩作兜底，不在每轮后额外要求总结。具体预算、事务和恢复见[上下文与记忆](CONTEXT_AND_MEMORY.zh-CN.md)。

`summary_for_user` 的展示信号、可选记忆写入和整理独立。完成钩子只安排本地维护；自动召回不收集后续用户消息作证据。预测默认七天到期，长期习惯无明确到期时间不会按年代删除。可召回记忆和验证材料分别最多 8,000 条活动记录，token 阈值不等于存储上限。模型整理仅由用户明确触发，使用既有内部 Runtime 任务，保持模型思考与输出配置，分完整记录/证据对、有界并发、事务提交和断点恢复。见[记忆维护](memory-maintenance.md)，其中历史报告保留原始实验范围。

远程交互通过 [subagent-remote-proton](SUBAGENT_REMOTE_PROTOCOL.zh-CN.md) 适配现有子 Agent、queue/insert、提问、权限与消息唤醒。当前是实验性 CardBush HTTP 绑定，不是 A2A 端点。远端权限与父请求取交集；断连只表示观察不可用，不等于任务停止。按父级隔离的凭据、跨宿主人类签证和独立 A2A 互通仍是发布门槛。

## 权限与隔离

界面提供「申请批准／完全访问」，命令沙盒另由宿主设置管理。默认 `auto` 策略在申请批准模式下使用可用沙盒，完全访问使用普通进程；管理员指定的 `required` 不会被会话参数或子 Agent 关闭。

Windows 使用 AppContainer，Linux 使用 bubblewrap。Linux 安装检测基于可信可执行文件、包管理器和实际运行能力，覆盖 Debian、Red Hat、Arch 及其他可识别的派生环境，而非发行版名称白名单。界面先检测，用户点击后才安装；检测不到安装方式时保留不可用原因。

命令沙盒与 Chromium 沙箱、路径审批、MCP 或插件权限是不同边界。Linux 暂无额外 seccomp 过滤，也没有 Windows Job Objects 对等的 CPU／内存限制。普通 SSH 命令不能凭桌面沙盒设置获得远端操作系统隔离。具体约束见[权限](PERMISSIONS.zh-CN.md)、[命令沙盒](EXECUTION_SANDBOX.md)和[进程资源](PROCESS_RESOURCE_PROTECTION.zh-CN.md)。

## 数据与更新

桌面数据位于 Electron 用户数据目录；独立服务使用 `--data-dir`。每个服务数据目录只允许一个进程拥有，访问令牌代表整个实例的管理权限，当前不提供多租户权限划分或共享目录多副本部署。

更新桌面不更新远端 Agent。更新服务需要保留实例 ID、令牌、配置、会话、插件、市场来源和技能资源，并等待正在执行的工作安全结束。队列可恢复；服务中断时正在执行的任务不会自动重放。内置服务技能位于数据目录的 `bundled/skills`，需随服务版本单独同步，不能覆盖用户的 `skills`。

修改共享协议、运行时或产品命令时，同时验证本地和 Agent 适配；修改系统专属行为时运行对应平台测试。发布时同步版本、双语 README、当前架构／功能文档和发布说明，再由同一标签构建两平台安装包。历史发布说明保留当时事实，不随新架构改写。
