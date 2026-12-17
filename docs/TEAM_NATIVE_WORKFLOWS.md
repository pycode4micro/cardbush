# 内置 Team 与注册员工

[English](TEAM_NATIVE_WORKFLOWS.en.md) · [简体中文](TEAM_NATIVE_WORKFLOWS.md)

Team 是 Runtime 内置能力，入口位于原 Team 页面和输入框的 `/team` 选择器，无需安装插件。主 Agent 和本地文本 assistant 都能管理员工和发起团队任务；通话继续使用原有轻量委派接口。

## 三个边界

| 组件 | 责任 |
| --- | --- |
| `subagent` fork | 在派发时复制父会话快照和意图；后续父会话输入不会自动同步。通过 `task_id` 显式发送补充任务。 |
| `subagent` clean | 独立岗位指令、工具范围、生成设置、可信 Hook 引用和只读 guard。可临时配置，也可通过 `agent_id` 复用注册定义。 |
| `team` | 保存流程、校验依赖、按并行数调度已有员工、记录结果、停止与显式恢复。节点执行仍调用同一个 subagent dispatcher，没有第二套模型循环。 |

员工注册和团队定义只在当前 Runtime 主机生效。员工可以使用主机已配置的模型；省略模型设置时新任务继承调用方当前默认模型。权限与可用工具始终受调用方和主机约束。

## 员工与会话

`list_subagent_options({})` 默认只返回员工概要、插件角色及远端 Agent，不重复输出完整工具清单或配置。员工与工具列表支持 `query` 搜索及 `next_offset` 分页。本地和插件 Agent 同列于 `registered_agents`，详情、派发和 Team 节点统一使用 `agent_id`。插件 ID 形如 `plugin:qa:reviewer`，请使用目录返回的完整值。插件自行管理角色定义，Team 只保存插件角色的概要和版本指纹。角色已更新时需启动新运行，停用后历史记录仍可查看。确需检查模型、默认设置及可信 Hook 时使用 `section: "settings"`，检查工具范围使用 `section: "tools"`。参见[工具按需返回](PROGRESSIVE_TOOL_DISCOVERY.md)。

```json
{"action":"save","expected_revision":0,"agent":{"id":"warehouse","name":"库存员","description":"核对库存与出库条件","system_prompt":"仅依据库存记录回答；缺少依据时说明缺口。","guards":["read_only"]}}
```

使用 `get_tool_schema({name: "subagent", action: "save"})` 加载注册参数，再通过 `call_tool` 调用 `subagent`。删除时加载 `action: "delete"`。默认定义用于派发。创建使用 `expected_revision: 0`，修改和删除必须带当前 revision，防止覆盖其他编辑者的修改。

```json
{"agent_id":"warehouse","prompt":"核对 SKU-42 的可用库存。"}
```

每次新任务创建独立会话；`task_id` 续接原任务的历史。运行时复用现有 SessionStore、会话日志、上下文压缩和恢复机制。岗位定义在任务首次派发时冻结；更新注册定义影响新任务，不会悄悄改写旧会话的角色。

续接任务读取该任务的历史、压缩摘要和执行记录。注册员工关闭主用户习惯和预测引用。只读员工不能执行修改类工具。

Hooks 只引用已安装且已受信任的 Hook ID；注册不能写任意可执行脚本或授予信任。主机全局 Hooks 仍然执行。当前内置 guard 为 `read_only`，在工具执行前拒绝修改类调用。禁用或删除注册后不能再启动或恢复该员工；删除注册不会删除历史会话。

## Team 工具

支持 `list`、`get`、`save`、`delete`、`run`、`resume`。`tasks` 提供进度、结果及停止，`await` 异步等待运行结束或新消息。`list` 默认只列流程概要，`section: "runs"` 列当前会话的运行摘要。`get` 读取完整定义，`save` 返回 ID、revision 等简短回执。

工具回执中的 `reference` 是可直接放进回复正文的 Markdown 链接。Team 的保存、查看和定义列表，以及注册 Agent 的保存、`list_subagent_options` 列表和按 `agent_id` 查看，都会返回该字段。内置 CardBush 可用时也有引用。点击后右侧栏按当前环境和 ID 读取最新定义，不启动任务。运行记录仍用 `run_id` 查询。

```json
{"action":"save","expected_revision":0,"definition":{"id":"order-check","name":"订单核验","max_parallel":2,"nodes":[{"id":"stock","agent_id":"warehouse","prompt":"核对订单中的库存"},{"id":"review","agent_id":"reviewer","prompt":"根据库存结果检查出库条件","depends_on":["stock"]}]}}
```

每个节点引用已注册、已启用的员工。无依赖的节点可以并行；有依赖的节点等待前序完成，只收到直接前序结果和本次任务输入。自引用、缺失依赖、重复节点和循环依赖在保存时拒绝。

```json
{"action":"run","team_id":"order-check","input":"检查订单 42，说明是否满足出库条件。"}
```

运行返回 `run_id` 及同一执行的 `task_id`。团队拥有独立的取消信号。使用 `tasks inspect` 读取状态和已有结果，使用 `tasks stop` 停止。可用 `await` 异步等待执行结束，Runtime 单独送达完成事件。这些调用的 `task_ids` 都使用运行句柄。

`tasks inspect` 默认返回最终节点（没有后续依赖者的节点）的完整输出，以及所有节点的状态、任务身份和 `has_output`。`result_node_ids` 标明最终节点。追溯中间证据使用 `tasks({"action":"inspect","task_ids":["返回的运行句柄"],"node_ids":["stock"]})`。完整运行结果保存在运行存储及管理界面中。

主会话仍在运行时收到完成通知，文本 Assistant 也能在后台完成后继续回复。通知携带最终节点产出及各节点状态。已通过 `tasks inspect` 读取的同版本最终结果只交付一次，读取中间证据后仍会收到最终结果。恢复运行产生新结果版本。普通主会话已经结束时，可在后续轮通过 `tasks` 读取结果。

`completed` 只表示节点执行结束，不代表内容经过独立核验。流程作者应在节点任务里说明交付物和验收条件；员工依据任务和上游证据工作，汇总时核对结论、指出缺失依据。主 Agent 交付有效成果，并区分已验证事实与员工建议；耗时原因需要实际证据，不能仅根据运行时间推断模型负载。

失败时停止派发后续节点，已运行的同级节点会完成。`resume` 保留成功节点，对失败且已建立会话的节点续接原历史。运行时重启后，未完成运行标记为 `interrupted`，必须明确恢复；不会自动重放可能产生副作用的操作。团队定义及员工定义按运行冻结，恢复不会换成后来编辑的流程。

## 存储和入口

管理入口位于应用中心的 **Team**。团队文档与内置 **bush-it** 共用文档展示和 Markdown 编辑器，默认展示完整文章，关系图仅作缩略概览或显式展开。支持导入/导出 `.md`，普通章节与执行任务可以混排，文档引用不自动成为执行依赖。聊天右侧详情也默认只读展示文档。格式和往返操作见 [bush-it](BUSH_IT.md)。

可选 `presentation.markdown` 保存文章的背景、理由、标题和普通笔记；省略此字段的执行配置更新会保留原文章。展示文档时以实际 `nodes` 与 `depends_on` 为准更新配置。文章正文不会自动进入员工的任务上下文；只有明确配置的任务指令、本次输入与直接依赖结果参与执行。

- `<runtime data root>/registered-agents`：带 revision 的员工定义。
- `<runtime data root>/teams/definitions`：团队流程。
- `<runtime data root>/teams/runs`：节点状态、执行快照、结果和错误。
- 现有会话目录继续负责上下文持久化与恢复。

管理界面通过 `runtime.agent_registry` 和 `runtime.team_workflow` 使用同一组存储。启动与恢复由有模型和权限上下文的 Agent 轮执行；界面负责编辑、查看和停止。旧 `team` 插件不再加载；其配置不自动兼容或迁移。

对话预览与工作摘要分别展示员工注册、Team 注册和实际执行。注册回执可点击查看当前定义，Team 成员可继续打开员工详情；员工使用岗位名称和工牌图标。历史摘要只保留操作类型、身份和任务 ID，不附带岗位指令等完整配置；点击详情才通过当前主机的 `get` 命令读取，配置默认折叠。注册和删除不会发布子任务派发事件。

`/team` 选择器支持搜索、上下方向键、Home/End、Enter/Tab 确认和 Escape 取消。选中的 Team 是草稿内的显式引用，发送和重新打开历史后仍可点击，在右侧查看 Team 注册流程及成员详情。选择只保存身份，不执行团队任务，也不把完整配置附加到输入中。工作区默认 Team 在发送时写入本条消息；草稿中的显式选择优先，后续切换默认团队不会改变已提交的消息。

## 验证

`npm run test:team` 覆盖注册与冲突、fork/clean 隔离、独立会话与任务续接、只读约束、DAG 串并行、父轮退出、停止恢复、重启中断、真实 Runtime 会话、文本 assistant 调度及管理界面。
