# CardBush MCP 接入

CardBush 已有原生 MCP 客户端。通过宿主提供的管理工具注册服务，使用 Runtime 实际发现的工具名调用。

本机 Assistant 和启用了子 Agent 的桌面普通会话将 MCP 配置和连接管理交给内置 [CardBush Agent](assistant.md#内置-cardbush-agent)。已经授权的第三方工具仍可通过 `search_plugins` 的 `mcp` 模式发现，并在各自的任务中使用。

如果用户要持续监控变化，先在发起会话查找[可订阅事件](agent-threads.md#桌面-mcp-接入)。来源已连接时直接核对路由。缺少连接时才委派接入或排障，收到回执后在原会话重新发现事件。服务器 ID 用于连接管理，订阅使用事件自己的 `service_id`。仅连通服务、安装插件或拿到工具调用权都不会启动监控。

## 内置文档插件

通过 `search_plugins` 的 `mcp` 模式查找 `plugin_pptx_documents`、`plugin_xlsx_documents`、`plugin_docx_documents` 或 `plugin_pdf_documents`。读取用对应服务的 `inspect_document`，新建用 `author_document`。设计、排版和复杂审校可按需参考同名技能。

`document_environment` 可查询执行主机的能力，传 `example` 为 `create`、`edit` 或 PDF 专用的 `font` 可获取示例代码。修改时沿用读取回执的 SHA-256，写到新路径。结构检查、公式重算和视觉验收分别以实际回执为准。桌面演示预览使用 `render_presentation`，PDF 逐页查看使用 `render_pdf_page`。Office 转换和 XLSX 重算依赖执行主机的 LibreOffice。

## 安装对象

根据任务涉及的组件采用对应流程：

| 对象 | 管理方式 |
|---|---|
| Blender、浏览器等软件自身的插件或扩展 | 该软件的安装、启用接口和文档 |
| 本地 MCP 服务程序及依赖 | 该服务的包管理器、安装或启动说明 |
| CardBush 的 MCP 连接 | 下述 CardBush 管理工具 |
| 需要复用或分发的 CardBush 插件包 | [插件管理](plugin-management.md) |

一个请求可能需要完成多行。第三方软件的名字说明操作对象，不代表 MCP 连接应该配置到那个软件里。单独注册 MCP 无需创建 CardBush 插件包。

## 宿主管理入口

- `mcp__cardbush_management__list_mcp_servers`：读取已保存的连接标识、Runtime 应用状态、连接健康及发现的工具名。凭据值不会返回。
- `mcp__cardbush_management__reconnect_mcp_server`：用上面返回的准确 `id` 重连一个已启用的插件或独立 MCP 服务，重新发现工具，不修改保存配置、不重启 CardBush。用于包外依赖更新或工具目录仍旧的情况；正常插件包更新自动重连。内置 CardBush 服务不接受这个操作。活动任务中返回 `pending` 时，结束本轮后再验证，不在本轮轮询等待自己结束。
- `mcp__cardbush_management__configure_mcp_server`：新增或修改指定 `id` 的连接；只修改传入的字段。`env`、`headers` 按键合并，键值设为 `null` 表示移除该键。`enabled: false` 停用，`true` 启用。
- `mcp__cardbush_management__remove_mcp_server`：移除指定连接，保留服务程序和外部软件插件文件。
- `mcp__cardbush_management__list_plugin_connections`：读取已安装插件的连接别名、实际地址、OAuth 选项、工具权限和配置版本；可用 `pluginId` 限定插件。
- `mcp__cardbush_management__configure_plugin_connection`：用准确的 `pluginId`、`componentId` 和刚读取的 `expectedRevision` 修改插件连接。只更新传入设置，保留其他连接、字段和插件清单；版本冲突后重新读取再合并。
- `mcp__cardbush_management__request_plugin_credentials`：为指定插件连接打开客户端凭据弹窗。用户在弹窗填写 OAuth client ID 和 secret，宿主加密保存，工具仅返回配置状态；不让用户把密钥发到对话，也不通过终端或浏览器工具读取密钥。

新增 stdio 示例，路径替换为实际已安装的服务入口：

```json
{
  "id": "example_service",
  "name": "Example MCP",
  "transport": "stdio",
  "command": "C:\\absolute\\path\\server.exe",
  "args": [],
  "enabled": true
}
```

HTTP 服务使用 `transport: "streamable_http"` 和实际 `url`；需要旧版 SSE 时使用 `"sse"`。启动所需的 `cwd`、`env` 或 `headers` 按服务说明提供。`plugin_` 开头的连接由插件拥有，使用插件连接工具修改，不交给 `configure_mcp_server`，不直接改写 `apps.json` 或包内清单。

插件 OAuth 配置可通过 `settings.oauth` 修改 client ID、scopes、回调地址等非密钥字段，也可由用户在“插件 → 服务与工具 → OAuth 高级配置”录入客户端密钥。私密录入即时保存到现有加密凭据库，认证时读取，不需要修改启动环境或重启应用。保存客户端凭据、完成浏览器授权、实际调用账户工具是三个独立状态，按事实验证。

注册应用的 `effective.auth: "openai"` 表示使用 CardBush 独立登录的 OpenAI 账户，用户从“设置 → 插件 → OpenAI 账户”登录，目标应用在 ChatGPT 中授权。此路线无需第三方 client ID/secret。`settings.provider: "openai"` 选择托管连接，已有 `server` 绑定需同时设为 `null`；`"direct"` 选择包内或用户直连。其他直连配置会保留，工具权限仍由 CardBush 管理。此接入为实验性能力，不依赖 Codex 程序或其登录文件，也不代表所有应用已经可用。

已有明确安装请求时按其范围执行。工具缺席时，如实说明缺少的是当前可调用的管理入口，不能据此断言 CardBush 不支持 MCP；内部 `mcp.update` 命令或配置文件路径不等于已提供的模型工具。使用当前版本实际可用的宿主界面或入口。

## 核对实际状态

管理结果分别返回配置与运行状态：

- `saved` 和 `configurationRevision`：配置已保存。
- `runtime.applicationState: "pending"`：正在热更新，不要求结束会话。结合 `applicationPhase` 和目标服务的 `updateState` 判断：`connecting` 正在连接；`waiting_for_calls` 等待该服务已发出的工具调用完成；`waiting_for_resources` 等待可用资源。其他插件与会话继续运行。
- `"applied"`：这一批配置已应用；再检查目标服务的 `health` 和 `tools`。
- `"failed"`、`applicationError` 或 `runtimeError`：按实际错误处理；旧连接仍可能存在，不代表新配置已成功。

以目标服务实际发现的工具名做适合该服务的验证。独立客户端测试可以验证服务程序，但不能证明 CardBush 已接入。待生效时先完成独立工作，随后读取连接状态，避免密集轮询或重复重连。目录变化会在同一会话的后续模型请求中同步。按当前完整定义用 `call_tool({name, arguments})` 调用。定义变更或离开上下文后需要重新加载。已执行的操作不会被更新流程重放。外部软件需要保持运行或单独启用桥接时，说明这一实际依赖。

插件技能已可见、MCP 工具仍缺席时，读取目标连接的状态。包版本和包内服务代码更新会自动触发本地服务重连，单独更新包外依赖时可调用 `reconnect_mcp_server`。用 `search_plugins({mode:"mcp",query})` 找准确工具名，必要时用返回的服务 ID 定向加载；`skill` 查说明，`plugins` 查本机安装包。搜索时可传 `include_schema:true`，在回执容量允许时直接取得可调用工具的完整定义。`catalog_only` 仅供查看，`mcp_event` 的结构用于事件过滤。缺少定义时用 `get_tool_schema({name})` 或 `get_tool_schema({names})` 加载，后者一次最多 16 项。加载不会重连 MCP，也不接受 `reload`。重连工具未暴露时，可用插件「服务与工具」中的「重新连接」。连接状态、凭据状态和实际业务回执分别查看。

内置工具和 MCP 共用上述加载、调用入口，无需按来源切换。加载与依赖该定义的调用必须先后执行；加载不授予权限。旧调用入口已删除；受限宿主仍须遵循加载结果返回的 `invocation`，不能通过加载定义绕过范围限制。

已有任务计划时，外部授权、连接建立或正在完成的工具调用等依赖可以用 `waiting` 和具体的 `waitingFor` 表示，并保留验证步骤。等待不等于完成；依赖解除后再显式恢复计划。
