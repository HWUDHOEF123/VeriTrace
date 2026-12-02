# VeriTrace

VeriTrace 是一款中文时序知识图谱调查与事实核查工作台。它支持将新闻报道、文档、网页、图片截图与分析笔记等多源材料自动抽取为结构化的实体与时序关系，按信源可靠等级（T1–T3）自动评估核实状态，并主动识别跨来源的事实冲突与时间线变更。依托交互式关系画布、毫秒级本地时间轴回放、路径追溯以及严格基于原文引用的 AI 调查助手，VeriTrace 坚持「AI 提议、人类裁决」原则，让每一条结论都可回溯至原始摘录、每一次修改都可审计撤销，适用于舆情复盘、尽职调查、事故溯源与科研/技术事件核查等复杂分析场景。

[离线体验](#快速开始) · [界面预览](#界面预览) · [中文需求文档](<docs/requirements(cn).md>) · [参与开发](#参与开发)

## 快速开始

### 离线样例（两条命令）

准备 Python 3.11、`uv`、Node.js 22.13+（22.x）和 pnpm 10.26+（10.x）。依赖安装需要网络或本地缓存。以下命令从仓库根目录分别在两个终端运行。启动后的 **离线演示** 可浏览只读官方示例（NVIDIA 与 LK-99 案件），无需数据库、账号或模型密钥。 [其他兼容版本](docs/requirements/13-setup.md#requirements)

```bash
(cd backend && uv venv venv --python 3.11 --allow-existing && uv pip install --python venv/bin/python -r requirements.txt && APP_MODE=fixture venv/bin/uvicorn app.main:app --host 127.0.0.1 --port "${API_PORT:-8000}" --workers 1 --no-proxy-headers --timeout-graceful-shutdown 10)
(cd frontend && pnpm install --frozen-lockfile && pnpm dev)
```

打开 [http://127.0.0.1:5173/](http://127.0.0.1:5173/)，在「官方示例」中进入 **英伟达 CEO 离职与召回风波** 或 **LK-99 室温超导复现风波**。若端口被占用，在两个终端设置同一个 `API_PORT`，并在前端终端设置 `FRONTEND_PORT`，然后打开 Vite 输出的地址。

### Live 模式

要创建案件、导入自己的材料或使用 **AI 分析**，请搭建 Live 模式。安装 Neo4j Community 5.26 或更新版本，从 `backend/.env.example` 配置 `backend/.env`，确认 `APP_MODE=live`，填入数据库密码与模型服务密钥，再按文档启动并注册账号。Live 中的官方样例仍为只读，也可以提问。 [安装与自检](docs/requirements/13-setup.md#one-time-setup) · [环境变量](docs/requirements/13-setup.md#backendenv) · [启动命令](#本地启动)

本地 API 绑定回环地址。Live 导入和分析会将相关材料（包括需转写的图片、抽取或检索使用的文本）及提问发送给相应的模型服务。调用按服务商规则计费，启动前的 `check_env.py` 也会发送测试请求。 [服务配置](docs/requirements/13-setup.md#requirements)

## 界面预览

以下为 **v2.1.11 官方示例**的工作台实拍。

![LK-99 官方示例的图谱画布与事件时间轴，展示 25 个实体、37 条关系以及从 2023 年 7 月到 12 月的时间轴分布](docs/assets/veritrace-lk99-timeline.webp)

*LK-99 室温超导复现风波官方示例。左侧列出 7 份信源、25 个实体与 37 条关系，画布呈现实体分组布局与红色虚线冲突标记，底部事件时间轴展示 2023-07-22 至 2023-12-15 的关系演化与复核标记。*

![NVIDIA 官方示例的主张冲突复核，画布高亮 Jensen Huang 与 Nvidia 之间的冲突关系，右侧复核详情并列对比两份主张的口径、陈述方、信源等级与证据入口](docs/assets/veritrace-nvidia-review.webp)

*英伟达 CEO 离职与召回风波官方示例。打开「待复核」查看主张冲突，画布高亮 Jensen Huang 与 Nvidia 之间的冲突连线，右侧逐卡对照 T3 与 T2 信源的陈述方、主张口径、有效区间及可展开证据。*

## 一次调查怎么做

1. **导入材料。** 添加文本、Markdown、有文字层的 PDF、图片或笔记，也可批量导入文件夹。抽取时用信源的参考时间定位「昨天」等相对日期。 [信源录入](docs/requirements/features/F1-source-intake.md)
2. **按事件时间查看关系。** 拖动时间轴，查看关系在该时点的状态，或沿图寻找跨材料的连接。时间轴和 AI 的「时间切面」都依据主张指向的事件时间，事后写下的材料仍可用于回看较早的事件。 [画布](docs/requirements/features/F2-graph-canvas.md) · [时间轴](docs/requirements/features/F3-timeline.md) · [寻路](docs/requirements/features/F5-path-discovery.md)
3. **回到证据作决定。** 从关系打开摘录和信源，核对原文、陈述方和口径。系统可提出主张冲突或关系结束时间的复核，由分析师决定是否采纳。 [复核规则](docs/requirements/features/F4-contradiction-review.md)
4. **带着出处提问。** 在 Live 的「AI 分析」中，可按全案或时间切面提问，点引用回到关系或原文。新会话默认只读，分析师可在自己的案件中调整权限。裁决和时间修订始终由分析师确认。 [调查 Agent](docs/requirements/features/F6-investigation-agent.md)

## 适用场景

| 领域 | 可以调查的问题 |
| --- | --- |
| 商业尽调与金融投研 | 某天谁在任？两家公司当时有哪些间接关联？ |
| 法律诉讼与合规审计 | 哪些合同、流水和邮件能说明履约时间？哪几份证词有出入？ |
| 调查新闻与开源情报 | 事件最早由谁披露？后续声明和影像各支持什么说法？ |
| 安全溯源与故障复盘 | 哪次变更发生在告警之前？日志支持哪条传播路径？ |
| 学术研究与历史考据 | 哪份档案最早记载这件事？后来的记述在哪些细节上有分歧？ |
| 案情推演与长篇叙事 | 角色的行踪能否与物证对上？两段叙事的时间是否一致？ |

## 工作原理

VeriTrace 用 Graphiti 的抽取能力从材料识别实体和主张，归并关联的证据，并在 Live 模式下将关系、证据和复核记录写入 Neo4j。浏览器读取案件快照，在本地更新事件时间视图和计算最短路径。 [系统架构](docs/requirements/07-architecture.md) · [接口与快照](docs/requirements/08-data-contract-api.md)

在材料量较小时，AI 直接阅读原文。在材料较多时，它先读含摘录的案卷，再按需检索案件中的关系、证据和信源。回答中的引用绑定到实际读过的关系或原文，分析师可打开引用检查原话是否支持结论。 [AI 分析与引用](docs/requirements/features/F6-investigation-agent.md#citations-and-answers)

## 参与开发

[英文规范索引与阅读顺序](docs/requirements/README.md#start-here) · [界面规范](docs/requirements/09-ui-ux.md) · [验证方案](docs/requirements/11-verification.md) · [交付与回滚](docs/requirements/12-delivery-and-risks.md)

### 本地启动

[本地开发启动命令](docs/requirements/13-setup.md#running) · [并行 Worktree 与命名空间](docs/requirements/13-setup.md#parallel-worktrees) · [同源启动与共享部署](docs/requirements/13-setup.md#shared-deployment)

### 测试

在 `backend/` 运行以下离线检查。已配置测试用 Neo4j 时，再运行 `venv/bin/python -m pytest -m neo4j`。在 `frontend/` 可运行 `pnpm typecheck` 和 `pnpm test`。 [浏览器验证](docs/requirements/11-verification.md)

```bash
uv pip install --python venv/bin/python -r requirements-dev.in -c requirements.txt
venv/bin/python -m pytest -m 'not neo4j and not live_llm'
APP_MODE=fixture venv/bin/python ../fixtures/verify_fixtures.py
```

样例校验覆盖 NVIDIA 与 LK-99 官方示例数据包以及 `fixtures/archive/` 中其他领域信源集的清单和文件哈希。 [样例数据与校验说明](docs/requirements/13-setup.md#running)

## 许可证

VeriTrace 采用 [MIT 许可证](LICENSE)。随应用分发的第三方组件及其条款见[第三方声明](THIRD_PARTY_NOTICES.md)。
