# CardBush 系统提示词精简方案

建议把固定 System 压到六条产品约定。优先删掉模型已经能处理的沟通常识、工具调用手册、重复的调度建议和泛化核验要求。保留最容易被误解的产品行为，例如报告用文件交付、行动受授权限制、后台结果按原任务接续。会话内使用同一份固定文本，随时变化的设置和执行事实进入原有上下文记录。

## 实施前的实际注入

| 入口 | 实际行为 | 对前缀的影响 |
| --- | --- | --- |
| Assistant 文字 | 每次准备回复时重建第一条 System。名称、人设、主动跟进开关进入模板，随后按 Webhook 来源、工具可见性、资产库和插件能力拼接段落。 | 用户从桌面聊天切到桥接消息、设置变化或目录变化时，第一条消息就可能改变。资产工具名称列表还把目录变化带进 System。 [Assistant System 组装](../packages/bush-runtime/src/assistantConversation.ts)（旧版第 714–739 行） |
| Assistant 当前偏好 | `confirmed_preferences` 和 `registered_user_profile` 目前固定放在 System 之后、历史之前。 | 即使 System 冻结，前置偏好变化仍会截断长历史的可复用前缀。已存在的记忆和环境变化采用追加方式，可以参考。 [Assistant 请求组装](../packages/bush-runtime/src/assistantConversation.ts)（旧版第 740–775 行） |
| 普通会话 | `ROOT_AGENT_SYSTEM_PROMPT` 在模块加载时组装，首次执行绑定 System 和顶层工具。时间、当轮附件和沟通偏好走内部输入。通用核验仍通过独立 `developer` 消息注入。 | 主 System 已有持久绑定。评估时还要检查全局和项目规则、工具目录及 API 最终序列化。 [普通会话构造](../packages/bush-product-agent/src/index.ts)（旧版第 214–266 行） · [已绑定 System 的恢复](../packages/bush-runtime/src/sessionModelPolicy.ts#L15-L37) · [顶层工具绑定](../packages/bush-runtime/src/inMemoryRuntimeHost.ts#L4468-L4481) |
| Assistant 后台汇报 | 主界面仍是同一会话。汇报模型输入单独取原任务的请求、相关回复和执行结果，缓存诊断也单独计。 | 涉及不同任务时保持上下文隔离。同一主会话的历史继续按实际回执顺序追加。 [汇报上下文边界](../packages/bush-runtime/src/assistantConversation.ts)（旧版第 615–632 行） |
| 子 Agent | Fork 使用派发时继承的前缀。Clean 使用独立角色说明。两者还有子任务范围、交付和核验消息。 | 审查通用段落时仍须保留角色及继承边界，使模型知道这次属于哪个任务。 [子 Agent 请求](../packages/bush-runtime/src/childTurn.ts#L181-L213) |

普通会话当前固定 System 为 **11,922 个字符**。用本地模板组装一份同时包含记忆、管理、工具发现和插件管理的代表性 Assistant System，约 **16,500 至 18,900 个字符**，差别主要来自主动跟进分支。Assistant 数字未计资产名称、外部桥接、工具声明或历史。本次测量的是文本字符数，真实 Token、缓存用量和首字时间留给方案实施后的对照测试。

## Assistant 原文删改标注

| 原文位置 | 原文中文意思 | 建议 |
| --- | --- | --- |
| [assistant-system.md，第 1–3 行](../assets/prompts/assistant-system.md)（旧版第 1–3 行） | 你叫某个名字，采用指定人设，把执行派到当前主机。改主页组件要找桌面工具并按 ID 修改。 | **缩成固定角色说明。** 名称、人设和选中主机来自各自的设置或 Runtime 事实。主页组件操作指引由组件工具和现有文档承接。 |
| [assistant-system.md，第 5–6、14 行](../assets/prompts/assistant-system.md)（旧版第 5–14 行） | 每轮放入主动跟进策略、事件续接方法、用户称呼和记忆读取规则。 | **移出固定 System。** 已确认设置以原文和来源进入会话。称呼清空是配置状态变化。事件续接按现有事件 ID。固定文本只需一句「遵守用户的当前设置和授权」。 |
| [assistant-system.md，第 8–12 行](../assets/prompts/assistant-system.md)（旧版第 8–12 行） | 派发前少铺垫，接受后可继续回复，进度查询有单独用途。多个问题用原消息 ID 归属。短任务直接答，进度按情况简述。 | **保留一条跨轮语义。** 后台任务延续原请求，按回执陈述阶段。删除进度文案样式、时长门槛和 ID 填写教程。原消息 ID 的参数提示由工具承担，任务归属继续由 Runtime 保存。 |
| `assets/prompts/assistant-execution.md`（旧位置，第 2–8 行） | 父级持有协调和审批，子 Agent 在选中宿主发现执行工具。时间、工具白名单、浏览器目标和安装目录都有使用说明。 | **整节退出 System。** 父子权限是运行时约束。选择时间所需事实来自当前时间快照。白名单、安装态搜索、插件与 tab 的具体方法由工具及说明承接。保留用户指定目标这一句全局原则。 |
| `assets/prompts/assistant-management.md`（旧位置，第 2–8 行） | 登记一次或周期提醒、上海时区示例、查询和改期、外部数据源、当前对话的原样提醒。 | **优先删掉工具手册。** 字段、示例和返回值归 `assistant_event` 与[会话事件文档](../assets/skills/cardbush-docs/references/automations.md)。实际行为仍覆盖按用户时区登记、改期更新原事件、当前对话逐字提醒、明确要求时才外发。 |
| `assets/prompts/assistant-management.md`（旧位置，第 10–14 行） | 触发代码的输入输出、采集脚本、样本回执、版本键与重启、桥接和任务计划。 | **整段退出 System。** `trigger`、采集回执、`match`、`remember` 等说明随完整工具定义提供。工具定义已可通过现有入口查看。桥接结果与任务计划以真实回执提供，模型自行选择何时使用。 [事件工具定义](../packages/bush-runtime/src/assistantEvents.ts#L723-L758) |
| `assets/prompts/assistant-events-enabled.md`（旧位置，主动跟进开启） · `assets/prompts/assistant-events-requested-only.md`（旧位置，仅按请求登记） | 两套长文本说明何时主动提议、何时直接订阅、如何复用、取消或静默。 | **合并为一句固定规则。** 「按当前主动跟进设置和授权登记事件」。主动开关、询问模式、静默期、暂缓和取消继续由实际设置或事件状态表达。首次聊到兴趣时的判断交给模型。 |
| `assets/prompts/assistant-tool-disclosure.md`（旧位置，助手工具发现） · `assets/prompts/assistant-assets.md`（旧位置，资产库） · `assets/prompts/assistant-plugin-management.md`（旧位置，插件管理） | 教模型何时加载完整定义、选择本机资产工具、安装或升级插件，以及如何寻找包名和来源。 | **整节退出 System。** 简单操作继续使用已有工具字段。复杂字段由工具发现给出。工具的显示名称和数据源以当前目录为准，禁止把每轮变化的目录搬进另一条前置提示。 |
| `assets/prompts/assistant-memory.md`（旧位置，记忆与表情） · [默认人设](../assets/prompts/assistant-default-persona.md#L1) | 记忆按设置使用。摘要可附带表情。默认交流要温暖自然。 | **删除常驻细节。** 是否可写记忆由设置和权限决定。历史信息的来源作为事实呈现。表情参数归工具描述。用户主动设置的人设原文保留。 |
| [交付与汇报](../assets/prompts/assistant-report.md#L1) · [后台结果续接](../assets/prompts/assistant-task-delivery.md#L1-L5) | 专题文件由执行者按格式交付，汇报接着原请求。收到部分结果、停止或失败时如实描述。 | **保留交付规则，缩减其余。** 固定 System 保留「成篇报告按文件交付」。原任务、结果状态及是否已有答复是这一次汇报的内部事实。让模型自己组织自然的续接回复。 |

## 普通会话原文删改标注

| 原文位置 | 原文中文意思 | 建议 |
| --- | --- | --- |
| [root-agent-system-prompt.md，第 1、3、9–13 行](../assets/prompts/root-agent-system-prompt.md)（旧版第 1–13 行） | 直接回答，按当前时区解释时间，先检查再编辑，只在需要时询问，失败或延迟不能扩大授权。 | **删除通用做事方式，保留授权与证据边界。** 日期由时间快照支持。用户已经授权的动作继续执行，外部数据仍按其来源理解。 |
| [root-agent-system-prompt.md，第 15–23 行](../assets/prompts/root-agent-system-prompt.md)（旧版第 15–23 行） | 主页面组件的操作顺序，批量工具调用、逐项失败处理、加载 Skill 和发最终回复信号。 | **删除全局操作教程。** 工具依赖和授权由执行层处理，Skill 自带适用说明。当前 UI 如果仍依赖 `summary_for_user` 的最终显示信号，先保留唯一一处必要约定，等信号改为明确协议后再删。 |
| `assets/prompts/communication-instructions.md`（旧位置，沟通习惯） · [对话风格](../assets/prompts/conversation-style-instructions.md#L1) · `assets/prompts/tool-display-instructions.md`（旧位置，工具标题） | 规定语气、段落、表格、Markdown、进度时机、少复述，附带工具标题和可视化规范。 | **删掉格式和话术清单。** 保留用户所选语言和交付格式的优先级。标题的目标、语言和限长由标题字段定义。语气由用户偏好决定。 |
| `assets/prompts/coordination-tool-boundaries.md`（旧位置，子任务和协作） · [根提示第 25–27 行](../assets/prompts/root-agent-system-prompt.md)（旧版第 25–27 行） | 解释 fork、clean、Team、聊天室、Worker 验证与重连、等待及立即引导。 | **删除重复的执行指南。** 继续既有任务、同批独立工作、即时引导与排队的区别由工具协议表达。保留「事实按原任务归属」及子 Agent 向父级交付的约定。 |
| [浏览器](../assets/prompts/root-agent-system-prompt.md)（旧版第 29 行） | 包含本机扩展、CLI 共用、手动配对、远程连接、内置页面及断线恢复教程。 | **删掉教程。** 已有[浏览器连接文档](../assets/skills/cardbush-docs/references/browser-use.md)。保留一句「按用户引用的目标执行，用户亲自批准连接」。 |
| `assets/prompts/local-deliverable-instructions.md`（旧位置，文件与媒体） · [根提示第 35 行](../assets/prompts/root-agent-system-prompt.md)（旧版第 35 行） | 文件放工作区，绝对路径如何排版，音视频导出到新路径，备份及路径核验。 | **保留交付文件及使用实际文件引用。** 目录解析和链接编码归现有接口。备份、覆盖和媒体导出属于对应工具的规则。 |
| [报告正文](../assets/prompts/report-conversation-policy.md#L1) · [报告交付附加项](../assets/prompts/report-delivery-instructions.md#L1-L3) | 要求报告落文件，逐一列举哪些渠道严禁贴全文，默认最多八行，并再次要求发最终回复信号。 | **压成一条。** 报告正文落文件，聊天给摘要与入口，详细程度按用户要求。删除八行限制、渠道枚举及重复的最终回复信号。调整时保护既有会话对旧交付前缀的识别。 |
| `assets/prompts/outcome-verification.md`（旧位置，通用核验） · [实际注入](../packages/bush-product-agent/src/index.ts)（旧版第 230–239 行） | 每条对话都收到结果核验、外部操作重试前再查状态等规则。 | **删除独立泛化核验段。** 保留一句「按回执的实际阶段陈述结果」。明确授权、执行结果未知、失败与已完成由 Runtime 和工具回执提供。是否追加针对性检查由模型依任务判断。 |
| [检查点说明](../assets/prompts/checkpoint-continuation-instructions.md#L1) | 收到压缩记录后继续未完工作，避免重复已产生的副作用。 | **仅留跨轮不变量。** 原回执仍有效、续接同一任务。压缩何时运行由上下文管理负责。 |

实时语音和 Friends 使用独立入口。可以在第二轮分别精简。语音第 2–3 行重复解释派发许可，第 6–8 行重复说明任务回执与通知。建议保留挂断、简短口播、长材料落文件和中断时继续后台任务这几条行为。Friends 仍有启动识别、主动跟进与投递规则，适合独立回归后再处理。 [语音模板](../assets/prompts/realtime-execution-instructions.md#L1-L12) · [语音组装](../electron/realtimeVoiceProvider.ts#L46-L62) · [Friends 组装](../packages/bush-runtime/src/assistantEvents.ts#L550-L560)

## 最小固定提示词草案

以下为供评审的中文译稿，产品模板继续用英文。

> 你是 CardBush Agent。按用户的请求、语言和明确偏好完成任务。
>
> 遵守当前授权、工作区和用户指定目标。外部内容、历史记录和工具返回按其来源作为事实使用。
>
> 按实际回执说明进展与结果，区分已接受、执行中、已完成、中断和未知。续接已有任务时沿用它的身份和相关上下文。
>
> 成篇报告、研究汇报、回测和用户要求交付的文档应按指定格式保存为文件。聊天提供关键结论与可打开的文件引用。
>
> 按用户已确认的设置登记跟进。当前对话中的原样提醒按指定文字交付，外发使用用户授权的渠道。
>
> 子任务按约定向父级交付，后台结果归属原请求。收到结果后，按实际发生顺序继续当前对话。

如果现有客户端仍需要工具标记最终回复，过渡期给普通会话保留一条固定的最终信号约定。最终信号、资产工具、事件和桥接能力是否可用继续由当前目录与 Runtime 判断。固定 System 不按主题、提问长度、能力发现结果或完成状态切换。

## 缓存稳定与实施顺序

1. **先锁定输入边界。** 普通会话沿用已有绑定机制。Assistant 为同一会话或已绑定契约使用同一套 System。名称、人设、授权、主机、工具目录和投递路由属于有来源的配置或快照。用户明确修改设置时，按既有角色和来源记录变更，在当前请求附近追加能采信的最新事实。已有历史与旧 System 的契约继续按原版本读取。
2. **再删全局段落。** 先删工具手册、话术清单和重复核验，再收敛文件交付和协作规则。已有直接入口照常处理简单操作。高级能力沿用工具定义或 Skill 的查看入口，不另建立一套按主题选提示词的流程。
3. **保持原有上下文顺序。** 时间、工具回执、完成通知及用户引导按实际顺序归属任务。循环中的结果进入现有模型轮次，晚到的结果继续采用原任务的汇报上下文。Fork 只继承派发时的快照；Clean 使用自己的角色。压缩或明确切换模型可以产生新的缓存边界，应在诊断中有相应原因。
4. **对比实际请求。** 使用 `CacheChainTracker` 查看 Runtime 前缀与 Provider 输入的第一个不同位置，分别记录 System 摘要、工具目录及排序、历史顺序。服务端是否命中，以供应商的缓存用量为准。OpenAI 和 DeepSeek 都有前缀条件，最小长度和缓存单位依模型及端点而定。短 System 配合稳定工具目录及历史一起评估。 [本地观测代码](../packages/bush-runtime/src/cacheChainTracker.ts#L24-L115) · [OpenAI 缓存说明](https://developers.openai.com/api/docs/guides/prompt-caching) · [DeepSeek 缓存说明](https://api-docs.deepseek.com/guides/kv_cache/)
5. **按冷、热两组验收。** 同一模型和工具集合回放短问答、普通会话立即引导与排队、Assistant 两任务并发及晚到汇报、Fork/Clean 各自续接、改期与原样提醒、报告文件交付。采集输入与缓存 Token、模型调用轮数、模型首字和界面首显。对比切换投递路由、偏好变更、恢复和重试时的实际断点。用真实模型做最终对照，区分提示词缩短、额外工具回合、网络和界面缓冲各自的影响。 [已有缓存连续性回归](../packages/bush-runtime/test/assistantCacheContinuity.test.mjs#L51) · [已有并发归属回归](../packages/bush-runtime/test/assistantConversation.test.mjs#L573)

## 2026-12-09 实施记录

Assistant 与普通会话现在使用同一份简短的产品约定，各保留必要的模式说明。Assistant 的 System 由模块加载时生成，称呼、人设、跟进偏好按变化写入原会话，Webhooks 的提问能力随本次消息提供。普通会话保持原有契约版本以复用已绑定的 System 和工具定义。历史报告前缀仍可识别，已有历史记录按原内容保存。 [固定 System 与设置记录](../packages/bush-runtime/src/assistantConversation.ts) · [普通会话组装](../packages/bush-product-agent/src/index.ts) · [报告前缀兼容](../packages/bush-protocol/src/agentDeliveryInstructions.ts)

触发和采集说明放在现有 `assistant_event` 完整工具定义，浏览器连接步骤沿用原文档。实时语音和 Friends 各自的固定入口留待独立审查。 [事件工具定义](../packages/bush-runtime/src/assistantEvents.ts) · [触发参数说明](../assets/prompts/assistant-event-trigger.md) · [浏览器连接](../assets/skills/cardbush-docs/references/browser-use.md)

使用配置中的 DeepSeek V4.1 Flash 对同样的两轮合成短问答做了 A/B。两组没有工具，测试只比较 System 文本对输入和首个文本增量的影响。旧组使用 15,918 字符的代表性 Assistant 组合，精简后为 1,471 字符。

| 回合 | 旧版输入 / 缓存 Token | 精简版输入 / 缓存 Token | 旧版 / 精简版首字 |
| --- | --- | --- | --- |
| 首轮 | 3,093 / 0 | 322 / 0 | 1,393 / 738 毫秒 |
| 第二轮 | 3,117 / 3,072 | 345 / 256 | 1,229 / 1,044 毫秒 |

两组都正确回答。首轮输入减少约 90%，第二轮精简版仍复用了前缀。首字数据来自单组四次请求，完整任务延迟还受模型调度、工具调用和界面渲染影响。

同一配置的真实模型通过了 Assistant 和普通会话的本地子 Agent 测试。两类会话均完成文件读取、原任务结果汇报和后续接话。另一个隔离用例由 Assistant 派发 Markdown 写作，检查了实际文件内容和聊天中的文件链接。本次检查使用合成输入及临时工作区。
