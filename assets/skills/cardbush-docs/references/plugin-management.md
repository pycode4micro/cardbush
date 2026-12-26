# CardBush 插件管理

界面入口为「更多应用 → 插件」；`@插件` 引用插件管理应用，实际操作通过当前会话暴露的管理工具完成。

安装已有包直接看[安装与更新](#安装与更新)。创建、打包或排查清单格式时再读 [CardBush 插件契约](plugin-contract.md)。

## 宿主与边界

- 按安装对象选择流程。同一任务可以同时包含外部软件的插件、MCP 服务程序和 CardBush 的连接配置；本 skill 只覆盖其中的 CardBush 插件包部分。
- 将第三方 MCP 接入 CardBush 时，搜索并读取 [MCP 接入](mcp-management.md)。可直接注册 MCP 连接，无需额外创建 CardBush 插件包。外部软件的插件步骤不适用本 skill，不影响继续完成 CardBush 端接入。
- 新包采用根目录 `plugin.json` 的 Agent Plugins 标准，OpenAI 扩展放在 `extensions.com.openai`；旧 `.codex-plugin/plugin.json` 和 Claude 清单保留兼容读取。插件仍安装到 CardBush，由 CardBush 管理目录、配置和生命周期。
- 不为本任务调用 Codex 插件安装/卸载工具、运行 `codex plugin`，或改写 `.codex` 的插件缓存和市场配置。用户明确要求其他宿主时，该任务不适用本 skill。
- 插件拥有自己的 skill、MCP 或 app 组件及原生返回结果。不要为安装插件新增统一事实协议或改造 Runtime Built-in Tools。
- 配置已安装插件的 MCP 服务时，使用 [MCP 接入](mcp-management.md) 中的插件连接管理工具。`list_plugin_connections` 提供别名与版本，`configure_plugin_connection` 修改用户配置，`request_plugin_credentials` 私密录入客户端凭据；这些操作不需要修改插件包。
- 先区分用户要创建插件包、安装已有插件、停用还是卸载。已有明确请求即可按其范围执行，不增加重复确认。

## 创建

1. 在用户指定的工作目录创建插件包；使用契约中的最小清单，建议按 `name` 命名新包。导入已有文件夹或 ZIP 时名称可以带版本号，安装器以清单 `name` 确定身份。图标和声明的组件路径必须实际存在且位于包内。
2. 根据需要添加固定目录 `skills/` 和标准 `mcp.json`；只有 skill 的插件不需要 MCP。需要 Hooks 时按契约声明当前已支持的事件和处理器。OpenAI 注册的 `apps` 可使用 CardBush 的实验性 OpenAI 账户连接，实际可用性取决于账户授权与工具发现。不把 Claude 的专属组件作为新包标准。
3. 用 CardBush 实际清单加载器校验组件及路径。创建完成不等于已经安装，清单中出现 MCP 名称也不等于工具已连接。

交付前按[打包与验证](plugin-contract.md#打包与验证)检查目标环境和启动入口。

## 安装与更新

插件安装和部署一样，由明确的用户任务触发，按目标主机执行。Agent 连接设置只管理连接；连接、重连、保存设置或读取目录不会复制本机插件、独立技能或启用状态。旧自动同步开关已退出使用，不引导用户寻找“同步”按钮。

本机安装支持含清单和可运行入口的源码目录或 ZIP。宿主复制源码、准备私有依赖并绑定托管解释器版本。安装后可以移走开发目录。离线安装、跨机器分发和自带解释器见[打包与验证](plugin-contract.md#打包与验证)。

本机 Assistant、桌面普通会话和内置 [CardBush Agent](assistant.md#内置-cardbush-agent) 都可在授权范围内直接查询市场、比对版本、安装和更新。下列管理工具的完整名称以 `mcp__cardbush_management__` 开头。卸载仍由 CardBush Agent 或桌面插件页处理。

搜索时可用 `search_plugins({mode:"mcp",query:"安装插件",limit:1,include_schema:true})`。返回完整 `inputSchema` 或上下文中已有当前定义时，可按定义使用 `call_tool`。只有摘要时，通过 `get_tool_schema` 读取缺少的定义。`catalog_only` 表示仅可发现，检索不授予执行权限。

1. 使用 `mcp__cardbush_management__install_plugin` 安装。本地安装只需 `{"source":{"kind":"local","path":"D:/plugins/example"}}`，路径是目标宿主上的绝对路径。插件 ID 从清单读取。可选的 `plugin_id` 必须与清单一致。
2. 市场安装需要 `source: {kind: "marketplace", source_id}` 和 `plugin_id`。用 `list_plugin_marketplaces` 查询市场。本机主会话可用 `search_plugins({mode:"plugins",query})` 查已安装包，CardBush Agent 可用 `list_installed_plugins`。桌面插件页也支持从市场和本地安装。
3. 更新前通过 `inspect_plugin` 读取同一来源的 `installed_version` 和 `candidate_version`，供 `install_plugin` 的 `update` 参数使用。更新沿用原有配置与凭据。`already_installed` 表示保留了已安装包，版本变化以回执为准。
4. 先看 `installed`、`enabled` 和 `installation`。个人包的 `path` 是安装位置，`runtimes` 记录绑定版本、启动路径、私有目录、安装时的包数和 Python 可选组。`direct_packages` 最多列出 12 个直接依赖及解析版本，`packages_truncated` 表示有省略。`external` 只记录插件声明的外部条件，`unverified` 表示尚未验证。已有回执可以直接转交，无需重查相同信息。
5. `mcp` 按服务记录握手与工具发现。`ready` 且 `tool_count` 大于零表示已有工具，`tool_names` 最多列出 12 个名称。只有资源的服务可能返回 `empty_catalog`。需要配置或等待更新的服务按状态处理，无需重复安装。纯 Skill 插件检查技能发现。根据任务和缺失证据决定是否进一步验证。需要实测业务时，把服务 ID 和工具名交给有权限的原会话调用。
6. 包中含 Hook 时，检查其定义是否已经在插件详情中由用户审核并信任。安装/启用与 Hook 信任分别生效；定义变更后旧信任失效，未审核的 Hook 保持跳过。报告实际状态，不代写信任配置。

委派安装时可以直接说明插件来源、预期结果和约束。包清单和托管运行时列表分别回答安装状态和解释器绑定问题。连接设置反映保存的配置，服务状态反映当前握手与工具发现。源码中的默认路径无法证明运行时的数据位置。需要查询业务数据时，原会话可在权限范围内使用已发现的业务工具，再根据结果决定是否排查配置或文件。

### 缺少依赖时

- 源码插件可在 `extensions.com.cardbush.dependencies` [声明可选组和外部条件](plugin-contract.md#依赖声明)。新装或更新时，托管解释器按版本共享，Python 的虚拟环境和 Node 的生产依赖按插件隔离。旧安装的回执缺少准备记录时，不能据此推断可选组已经安装。

- 发布包按声明的入口运行。若入口缺少随包交付的模块，向构建方交接插件 ID、版本、服务 ID 和原始错误，优先取得修正后的包。凭据或外部服务问题按[连接配置](mcp-management.md)处理。
- Python 源码入口使用 `python` 或 `python3`。安装器先读根目录 `pyproject.toml` 的静态 `[project].dependencies`，未声明时读 `requirements.txt`，仅接受普通包名和版本条件。Node 入口使用 `node`，生产依赖需要 `package.json` 和 npm v2/v3 的 `package-lock.json`，预先编译入口，安装时不运行生命周期脚本。
- `install_plugin` 可按需传入 `mirrors.python`（PyPI simple 地址）或 `mirrors.node`（npm registry）。宿主依次使用本次指定值、`PIP_INDEX_URL` 或 `NPM_CONFIG_REGISTRY`、官方源。只使用可信 HTTPS 或回环 HTTP 地址，不携带凭据、查询和片段。失败不会自动换源。按回执的 `stage`、`code`、`source` 和 `diagnostic` 判断是否调整来源。准备失败保留旧包。
- `list_managed_runtimes` 的 `referenced_by` 按版本列出已安装插件的绑定，停用插件仍计入。保留 `protected_versions` 中的版本，遇到 `unknown_receipts` 先检查相关插件。切换活动版本不改变已有绑定。
- `ensure_managed_runtime` 提供解释器。构建需要有终端权限的 Agent。内置 CardBush Agent 直接回报缺项，无需反复搜索工具或宿主源码。不要向共享解释器安装插件依赖或手写宿主的私有依赖记录。
- 依赖修复后用 `reconnect_mcp_server` 重连，核对实际工具发现。`get_tool_schema` 只读取工具定义。

### 在指定 Agent 安装插件和依赖

1. 从用户请求、当前会话和已有连接确认目标 Agent、运行主机与服务账号、数据目录，以及所需插件 ID、来源和版本。远程任务中的 `local` 是远程服务所在主机，当前桌面的插件目录不等于目标安装目录。检查目标上已有包、用户修改和连接配置；同版本且可用时直接验证，缺项才补齐。
2. 阅读指定包的清单、Skill、依赖声明和安装说明。已有市场来源时在目标 Agent 使用其市场安装流程；本地包只传输这次指定的包，通过当前可用且已授权的 SSH／文件通道送到目标暂存目录。不要镜像整个本机插件或技能目录，不传输虚拟环境、密钥、私有 `.env` 或浏览器登录态。独立技能也只按明确请求安装到目标技能目录。
3. 使用目标宿主提供的安装入口校验并安装。服务端的 `plugins.install` 接受目标主机上的包路径；`plugins.marketplace` 提供预览与安装。这些是受鉴权保护的宿主接口，只有当前工具实际提供入口，或已有授权的服务管理通道时才调用，不把接口名称当作模型工具。入口不足时先准备并校验完整包，再说明具体缺少的安装步骤；不通过覆盖运行中的目录或热改配置伪造成功。
4. 在运行 MCP 的主机和账号下，按下一节检查并配置实际缺少的运行时、依赖与连接参数。按锁文件和目标环境选择安装命令，复用现有环境；安装在远端的依赖不能用本机安装成功代替。已有明确安装及依赖配置请求时，直接在授权范围内执行，不重复要求确认。
5. 回读目标插件 ID、版本、安装／启用状态和发现结果，验证解释器、依赖导入、MCP 握手及预期工具。只有 Skill 的包验证技能发现即可。更新因活动任务而排队时说明待生效；包安装成功但服务失败时保留配置并报告具体缺项，不宣称完整可用。后续验证遵循现有生命周期，不强停用户任务。

报告目标 Agent、实际安装位置、插件版本、环境配置位置和验证结果。部署 Agent 本身不会自动发起插件安装任务；用户也可在目标 Agent 会话中直接要求“按 cardbush-docs 安装这个插件并配置依赖”。

### 接收端根据实际环境配置

用户要求在当前 Agent 使用或修复刚安装的插件时，读取该包的 Skill、依赖声明和实际连接错误，再决定需要做什么。保留目标端连接参数，符合托管依赖条件时复用安装入口。显式解释器路径和插件自己的启动脚本仍按包声明运行，目标机使用自身的环境。

- 以运行 MCP 的主机和账号为准核对系统、架构、Shell、工作目录、运行时与可写目录。独立 Agent 中 `local` 指 Agent 所在主机，服务账号的 PATH、用户目录和桌面会话可能不同于 SSH 登录账号。缺少一次连接不能证明整台机器没有能力。
- 按包声明选择目标端可用的解释器和安装方式，优先使用现有独立环境及锁文件。只处理当前功能的真实缺项，保留资源保护与并发限制；不要复制源机虚拟环境或批量改写其他插件。无法取得依赖时报告具体失败，不原样循环安装或重提业务任务。
- 配置名称和值应对应目标环境。使用宿主支持的连接设置或插件约定的私有配置位置，保留已有参数与权限；缺少凭据时使用可用的私密配置入口。不要从打包机器自动收集环境变量、密钥或登录态，也不要把值写入 Skill、聊天或普通日志。
- 验证覆盖当前用途：解释器和模块能加载、MCP 实际握手并发现预期工具；若任务需要 GPU，再核对对应原生库和进程可见性。“能识别显卡”“能编码视频”并不证明其他 GPU 功能已可用。默认做不调用模型、不提交业务任务的检查；范围不足就说明未验证的部分。

把已经配置的位置、适用环境和剩余缺项简短交接给后续任务，已有配置不必重复执行。Skill 是目标 Agent 的按需指导，复制文件不会自动发起模型任务，也不需要新增 Hooks 或宿主安装器。

## 停用与卸载

- 停用：保持 `installed=true`，设置 `enabled=false`。
- 卸载：CardBush Agent 用 `list_installed_plugins` 核对准确 ID，再调用 `uninstall_plugin({plugin_id})`。桌面也可用插件页的卸载入口。宿主先停止相关服务，再移除个人安装目录、插件专属数据、配置及凭据，共享账户与独立 MCP 保留。内置组件只能停用。
- `removal_pending` 表示宿主已记录待移除，待相关调用结束后才能完成，可以用相同 ID 重试。`uninstalled` 表示宿主确认已移除，`already_absent` 表示已不存在。不能仅将 installed/enabled 改为 false 冒充文件移除。
- 当前版本若未暴露可调用的卸载入口，如实说明缺口；在代码开发任务中复用现有 Product Host 实现补接入口。不要伪造成功、将停用冒充卸载，或绕过宿主直接热改配置文件。
- CardBush 自身窗口受 Computer Use 保护。缺少可调用的卸载入口时，用户可以在「更多应用 → 插件」卸载。

## 完成标准

报告准确插件 ID、包位置、安装/启用状态以及已验证的组件。将“包已生成”“包已安装”“组件已可用”分别按证据说明。仅写好 skill 不会自动赋予模型新的插件管理工具。
