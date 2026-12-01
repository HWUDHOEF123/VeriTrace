# F6 调查 Agent 共享契约

`agent-turn-golden.json` 供 A1 的脚本 provider 与会话存储测试、A2 的工具测试及 B1 的 SSE 与重开会话测试共用。图谱起始为 v7，案件时区为 `Asia/Shanghai`。所有 `*_ts` 都是 UTC epoch 毫秒。

- `session` 是 `create_session_request` 的返回。空标题在首问后取问题的前 24 个字符。
- `turn_1` 和 `turn_2` 各含请求、按模型响应及调用顺序组织的 `model_rounds`、模型最终输出、SSE `frames`、持久化节点和按答复 ID 重开的 session。脚本 provider 将每个 `calls[].arguments` 序列化成原生 function call 的参数字符串。
- `quote` 固定独立原话路由的返回，`confirmation` 固定首次确认、重试和重开时的提议节点。独立的 `citation_validation` 与 `error_frame` 用于异常分支测试。
- SSE 样本的 `event` 是帧名，`data` 是帧内 JSON。回合 1 的正文与下一步一起传给流，最终答复节点正文移除下一步部分，问题归入 `done.next_steps`。成功的写调用以 `action` 或 `proposal` 记录，也计入 `done.steps`。
- 上下文依次为系统提示、案件指引、案件地图、小案件全文（适用时）、分支摘要、当前用户载荷。共享回放中的原文端口为空，独立测试覆盖全文分支。

## R8 权限、批次与样本变更

- `AgentMode` 取 `read_only`（只读）、`review`（需审核）或 `auto_organize`（自动整理）。会话列表和详情返回当前 `mode`。PATCH 可单独发送 `mode`，省略即沿用会话偏好。服务端在开始回合时把有效模式冻结到用户节点；`AgentTurnRequest` 沿用原有字段。缺少 `mode` 的旧会话和旧用户节点均按 `review` 解析，服务端序列化时补出该值。前端会话摘要和详情均要求 `mode`；读取旧用户载荷时使用 `review` 作为缺省值。
- `session`、`turn_1.reopened` 和用户节点 `u1` 的模式为 `review`。回合 2 前切换至 `auto_organize`，重开的会话及用户节点 `u2` 反映这次切换，重开路径中的 `u1` 仍保留 `review`。回合 2 继续呈现即时创建猜想和等待确认的复核裁决。独立向量 `review_hypothesis` 展示同一创建猜想操作在 `review` 下的 `proposal` 帧和 `proposed` 工具回执。
- SSE、内部存储和重开的 `step` 载荷共享两个可省略字段。同一回合内，来自同一条模型响应的工具步骤共享整数 `batch`，每回合首批为 1，依次递增。仅该批首个步骤可携带 `intent`，取自携带该批工具调用的模型响应中公开文本的第一句。回合 1 中，`st1` 与 `st2` 为第一批，`st1.intent` 来自 `model_rounds[0].text`。第二批 `st3` 与 `st4` 的模型响应没有公开文本，两个步骤都省略 `intent`，前端根据已校验的工具参数显示动作描述。旧步骤省略 `batch` 时，按原顺序每步单独展示。缺失字段在传输时省略，无需填入 `null`。
- 所有公开文本分片实时发送为 `token`，包括工具批次的前言。前端在收到本批首个回执（`step`、`action` 或 `proposal`）时清除临时正文。若有步骤意图，其标题显示前言的第一句。最后一批回执之后的 `token` 构成最终答复，与重开时的答案使用相同的下一步拆分规则。直接作答时从首个 `token` 开始显示。
- `reasoning` 帧为协议兼容保留。面板不展示推理文本；批次意图只取自公开文本。C0 的静态契约测试逐字段验证 R8 样本；旧运行时的 ASGI 回放期望由该样本派生。R8-AG 接入运行时后恢复原样比对。

## 分支摘要

从根到当前请求的 `parent_id` 遍历。输出以下三节，使用 LF，节间一行空行，末尾无换行。空节输出一行 `（无）`。

1. `## 已完成回合` 下按路径顺序输出每个成功回合。先写 `问题：{text}`，再写单独一行 `回答：`，再写已保存的 Markdown 正文，原样保留正文里的引用。多个回合之间空一行。
2. `## 可核对的标签` 下先列 R、再列 S，各按数字升序。同一标签只列一次。R 行为 `- [R1] 关系 r1（版本 3）`。S 行为 `- [S1] 信源 s1，第 0 块，摘录 ev1（读取版本 7）`。缺块号或摘录 ID 时省略相应逗号短语。F6 要求仍可核对的绑定才可进入这节。
3. `## 动作与提议` 下合并按路径顺序逐行列出当前状态。格式为 `- 动作 ac1 · create_hypothesis · applied` 或 `- 提议 p1 · resolve_review · pending`，使用读摘要时的节点状态。

发生图谱漂移时，在三节前加 `图谱已从 vA 更新到 vB` 和一行空行。历史超预算时从最早回合开始，将其回答裁到前 300 个字符。仍超预算时移除最早的回合块，并在第一节开头列 `（已省略 N 个回合）`。当前回合的请求、原生模型消息与推理不进入摘要。`turn_2.digest` 是接续 `a1`、图谱仍为 v7 时的精确文本。

## 会话与引用

- `AgentTurnRequest.text` 去除首尾空白后须有 1–4,000 个字符。上限沿用旧 QA 的数值。省略 `thinking` 时，使用案件 `qa_default`。`window_start_ts` 和 `open_detail` 可以省略或传 `null`。
- `AgentSession.nodes` 为全树骨架，只有用户节点带 `question_text`。`path` 按根到所请求节点的顺序返回 `{id, kind, payload}`，状态用 ID 从骨架查找。节点串联到前一节点，`seq` 在每个回合从 0 起算，`turn_id` 是该回合的用户节点 ID。
- 用户节点状态为 `running | done | error | canceled`，最终回答为 `done`，工具步骤为 `done | error`，动作是 `applied | undone`。提议沿用 F6 的五种状态，包括从 `suggested` 回合降级的即时动作类型。
- `step.issued_tags` 与 SSE 中的同名字段传完整绑定，含调用重新使用的标签。台账按原始绑定复用标签。S 标签的 `char_range` 是块内按 Unicode 字符计数的半开区间。展示时可用路径上第一个带该 S 标签的步骤 ID 调用 quote 路由，返回 `{text}`，最多 600 字。小案件全文的预发标签记录在本回合首个 `read_source` 系统步骤，该步骤不占工具预算。`citations.judgments` 恒为空数组。
- 重开步骤载荷含参数和中文摘要。原文和结果在内部步骤载荷，撤销数据在内部动作载荷，对象 CAS 版本在内部提议载荷。重开动作返回派生的 `undo_available`。确认成功时，同一事务写入提议节点的 `decision_id` 和提交后的 `case_version`，重复确认从这两项恢复原始回执。

## 工具接口

- `ToolSpec.parameters` 可直接放入 OpenAI 兼容的 `function.parameters`。严格模式下各对象的全部字段都在 `required` 中，默认语义由参数说明与显式值表达。`false` 表示默认可见范围，`""` 表示首页游标或无文本值，`[]` 表示无筛选，搜索时空 `kinds` 使用 `entity`、`relation`、`source`。关系工具用 `"any"` 表示不筛选复核状态，用 `"reference"`、`"none"` 表示默认时刻及无窗口。原文工具用 `"first"` 表示从首块开始。
- `limit` 的默认值和上限分别为搜索 20/20、关系列表 40/40、摘录 5/5、复核列表 20/40。A2 校验 `get.ids` 的 1–10 条限制及其他业务约束。A1 仅在当前回合的分析师输入明确要求时，将 `include_hidden: true` 传给工具。
- `act` 须按 `ACT_ARGUMENT_SCHEMAS[kind]` 再校验 `args`。复核裁决的 `verification_states` 和 `invalid_at_ts_by_relation` 用带 `relation_id` 的数组表达，校验 ID 唯一后转为现有服务的字典。`"suggested"` 使用复核原建议时间，`"open"` 在创建假设时表示无终点，时间编辑中的 `"unchanged"` 对应省略字段，`"clear"` 与恢复自动核实的 `"auto"` 对应服务层的 `null`。版本与权限由服务端提供并校验。
- `AgentReads.get_snapshot` 提供案件时区与对象隐藏状态。A1 为每批并发读取提供同一个固定快照。证据和原文块读取都传该版本。块端口按包含 `start_chunk_index` 的起点升序取块，长块的字符分页由 `read_source` 工具完成。live 与样例的存储来源由端口实现区分。
- `get`、`list_relations` 的关系行，以及 `get`、`list_reviews` 的复核 `members`（以关系 `id` 标识）附 `support`。该列表仅复用当前路径或本回合已发放的同版本 `S#`。摘录须有精确证据绑定或能在已加载的完整块中唯一定位。没有精确出处时返回 `[]`。多个关系在同一信源、块内有共同字符时带结果内的 `shared_quote` 编号。关系属于多处共用原话时列出多个编号。所有保留的出处标签所属信源计入 `source_ids`。受长度限制时可以省略整行，单行标签过多时以 `support_omitted` 记录省略数。
- `ToolResult.payload` 是工具的模型可见业务字段，读结果还带图谱 `version` 与 `excluded_hidden_count`。步骤的 `result_json` 存业务字段。`issued_tags`、`quotes` 与 `source_ids` 为台账和追溯元数据。`act` 发给模型的业务字段遵循 F6 的 `applied` 或 `proposed` 信封。

## 规范对照

SPEC-7 的写操作段只列出了 `proposed` 返回体。F6 正式规范补齐了 `applied` 返回体，本契约覆盖两者。决策来源按 08 投影到原有 `DecisionRecord.inputs`，决策的 `actor` 仍为 `analyst`。
