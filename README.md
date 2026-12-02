# DSH 心智系统

[English](README.en.md)

DSH 心智系统给 DeepSeek Harness（DSH）增加一组能够协同工作的能力：记住项目中的决定，在问题反复出现时提示换个角度，执行任务并检查结果，再让有证据支撑的经验成为未来工作的候选依据。六个组件通过一个插件包装入宿主，由宿主和 agent 结合当前任务调用。

![心智系统的实时架构图](packages/dsh-mind-system/assets/shot-graph.png)

## 一眼看到的五件事

**① 实时架构让数据流可见。** 面板展示记忆、召回、体检与收件箱之间的关系，并在有观测时标出活动或结果；静态关系和缺少近期证据的路径也会明确显示。上图是某一时刻的截图，数字不是当前实时读数；具体颜色与线型以面板图例为准。

**② 记忆逐层蒸馏，写入有闸门。** 每日记录可整理为功能经验，再提炼可迁移原则；道从至少五条法萃取并经过形态检查。能力台账和技能库分别记录可用工具与可执行程序，不是道之后的蒸馏层。写入不满足对应闸门时会被拒绝并说明原因。

**③ 技能有分层和生命周期。** 技能库结合已记录的使用信号与生命周期展示通用、专项、实验三个层级；陈旧扫描可以将符合条件的技能标记为过期或归档。记录未覆盖的调用不能视为没有发生，使用记录也不能单独证明任务成功。

![技能金字塔与筛选](packages/dsh-mind-system/assets/shot-skills.png)

**④ 发现问题并提示复核。** 体检可将发现投递到问题收件箱；CLIS 在满足介入条件时可针对重复失败提示复核因果结构。提示是否触发、是否被采纳，需要分别查看实际记录。

**⑤ 执行结果可验收，也可回查。** 运行时按你选的判据检查真实产物——排序是否保留重复行、JSON 字段是否齐全、输出是否逐字节匹配。通过只说明产物满足了那条判据，不冒充「问题已解决」。

## 为什么做它

一次故障可以在一场会话里修好。两周后它又出现，接手的人往往要重新回答三个问题：当时为什么选这个办法？它在哪些条件下有效？交付时究竟检查了什么？聊天记录里可能有结论和命令，却很难从中找出一份下次还能用的判断依据。

这套插件面向长期用 DSH 做事的人。我们的目标是让 agent 不只完成眼前一步，也能在后续工作中找回依据、发现反复失败的迹象，并把执行和验收留下的证据用于改进。个人开发者隔周回来可以接着做，团队成员也可以沿着原文和任务记录核对决定。

## 一次任务，能力怎样组合

假设你说：“队列积压又回来了，上次扩容有用，但过一阵又恶化。查清原因并修好它。”你不需要先记住每个插件的名字。在已装载的宿主中，一次工作可以这样展开：

1. **先找线索。** 会话中的相关信息可能触发记忆召回；agent 也可以主动搜索以前的容量决策、回读原文，核对当时的约束。项目资料已在 SAG-Wiki 中索引时，还可以检索相关正文。
2. **再判断问题。** 如果现象呈现“压下去又反弹”，处境提示可以引导 agent 考虑因果结构；CLIS 根据已提供的观察分析是否存在反馈，信息不够时保留未知。若团队盯着队列长度却没有衡量用户等待，问题重审可以帮助重新定义要测的结果。
3. **动手并核对。** agent 选择合适的宿主工具执行工作；需要使用执行运行时时，可以为具体产物选择验收条件。运行记录会保留状态和判据结果，便于之后按任务核查。
4. **留下可用的依据。** 有价值的决定可以回流记忆。下次遇到相近问题时，agent 能再检索和回读这些材料，而不是仅凭对上一次聊天的模糊概括继续推断。

这是一条**可能的协作路径**：实际调用由任务、配置、宿主能力和 agent 判断决定，不是每次都会运行所有组件。自动召回、提示、工具执行与验收各自能证明的事情也不同；例如，检索命中说明找到了线索，并不证明结论已被采用或任务已经成功。

## 主动工作与自成长

系统不只等待人逐个点工具。装载并满足条件后，记忆组件可以在会话开始步骤前提供相关线索；处境组件可以根据输入提供判断提示；CLIS 对符合条件的重复失败可以注入复核提示；体检可将发现投递到问题收件箱，供后续核查。启用巡检时也会按配置安排检查并生成报告。具体是否触发以及 agent 是否采纳，要看各自的记录和实际会话。

执行后的经验也可以逐步进入下一次工作：

- **记忆积累。** 从可回查的记录中整理功能经验和可迁移原则，再通过索引供后续检索。层级检查约束记录的形态，内容是否真实仍需回看来源。
- **修复候选。** 对配置了主线构建监听的源码副本，受管文件变化可自动触发检查；必要时构建、复验并记录任务。系统按当前实现版本统计不同目标快照；达到门槛可提出候选规则供审阅。
- **从技能候选到可调用版本。** 使用记录可以提名候选。对于逐行去空白、排序和去重，宿主可用预先登记的输入和期望输出验收候选程序。该版本的所有登记用例通过、蒸馏来源可复用后，可在技能面板审阅并发布带版本的调用名。旧回执无法发布改过的正文，来源暂停后宿主停止交付该发布版。[用例配置](packages/dsh-execution-runtime/README.md)
- **治理与复核。** 阀门记录候选的准入或拒绝理由，人工确认、宿主授权和验证条件按对应路径执行。候选和读数并不自动证明规则有效、已经被人采纳，或未来任务一定成功。
- **把经验变成可复核的候选。** `clis_bridge_explore` 先找"同源异果"的证据，只有现有观测无法区分时才需要新的中间维度；提供观察者和判据（`frame`）并指定基线后，还会在单独的留出案例上比较新旧规则，区分基线反例、保留用例与退回案例。多个候选在证据上打平时，这项比较可以决定采用哪一个。它比较的是调用方提交的预测与观测，不等于规则已被真实任务采纳或已改善结果。[桥接复核示例](packages/dsh-clis/README.md)

复核记录只统计能成为证据的调用（记忆读取、改动、周期控制与复核问答）；普通工具流量不会耗尽有界账本，长会话因此不会在复核中途自锁。已越界的旧会话不会因代码更新自动恢复，也不清空旧状态冒充恢复。

例如，整理含重复行的名单时，运行时可以用 `sorted_lines` 同时检查排序和每行出现次数。通过说明该文件满足这条判据；团队仍需决定这是否覆盖了交付要求。

## 从源码安装

需要已能运行会话的 DSH、Git、npm 和 Node.js **22.23.0 或更高版本**。这是默认启用的六个组件中要求最高的 Node.js 版本。[DeepSeek Harness 项目](https://github.com/deepseek-ai/deepseek-harness) · [执行运行时的版本要求](packages/dsh-execution-runtime/package.json)

1. 将仓库克隆到可以长期保留的目录。保留 LF 换行，构建脚本会按原文匹配并改写部分成员文件。

   ```sh
   git clone --config core.autocrlf=false https://github.com/Chandlersn/dsh-mind-system.git
   cd dsh-mind-system
   ```

2. 在仓库根目录安装合成包中 `meta` 成员的运行依赖，再生成并核对合成包。最后一条命令应打印 `verify-combined: ALL PASS`。

   ```sh
   npm install --prefix ./packages/dsh-mind-system/meta --workspaces=false --ignore-scripts --no-package-lock --no-audit --no-fund
   npm run build
   npm run verify-combined
   ```

3. 安装前查看下节的数据与配置选项。在目标 DSH 配置档的「插件 → 添加插件」中选择本地目录，填入 **`packages/dsh-mind-system` 的绝对路径**。也可在仓库根目录运行以下命令，将 `web` 替换为你的配置档名。

   ```sh
   dsh plugin --profile web add ./packages/dsh-mind-system
   ```

4. 查看安装结果，若宿主提示需要重启，重启该配置档并打开新会话。同一配置档中只启用一份成员，避免独立包与合成包重复注册。本地目录安装会链接到所选目录，后续重新构建可能改变宿主读取的代码。

### 数据与配置

使用自己的部署副本时，可在安装前编辑合成包[装载配置](packages/dsh-mind-system/cordis.patch.yml)中对应 `id` 的 `config`。已有部署则以该配置档实际加载的成员配置为准。

| 成员与设置 | 默认行为与可选配置 |
|---|---|
| `memory-manager` · `memoryRoot`、`collideRoot` | 记忆默认写入 DSH 数据目录的 `memory/`，多个会话可共用。`collideRoot` 指向面板查看的洞察笔记，仓库装载配置带有开发机器的路径。请换成自己的笔记目录，或移除该项以使用 `DSH_COLLIDE_ROOT`，两者都未指定时使用宿主工作目录下的 `collide/`。[目录解析](packages/dsh-memory-manager/server.js) |
| `memory-manager` · `captureUserTurns` | 默认关闭用户消息自动采集。显式开启后，符合条件的消息可能被脱敏、截断并写入按日保存的记忆。直接用编辑工具写文件另走文件写入路径。[采集与存储](packages/dsh-memory-manager/README.md) |
| `mind` · 输入采样 | 未命中或歧义输入可能以脱敏、截断的摘要留存。要关闭采样，在启动宿主前设置环境变量 `DSH_MIND_SAMPLING=0`。[采样实现](packages/dsh-agent-mind/src/sampling.js) |
| `execution-runtime` · `analysis.allowDynamic` | 合成包启用动态异常分析。任务目标、路径、工具参数、结果及证据引用可能发给宿主配置的模型服务，且无法保证脱敏。处理受限数据时可设为 `false` 关闭这条动态分析路径。预注册任务模板默认为空。[运行时接口](packages/dsh-execution-runtime/README.md) |

## 验证安装并开始使用

在新会话中输入「请调用 `mind_signals` 和 `runtime_verifiers`，告诉我内置信号数，以及哪个验收方式适合检查排序后的文件。」查看实际工具结果。前者当前内置 15 条信号，后者应列出 `sorted_lines`。该判据会同时检查排序和各行出现的次数，适合发现排序时误删的重复行。需要排查漏装成员时，按下表分别调用对应工具，并检查 DSH 中该成员的装载状态。

| 要解决的问题 | 会话里可以怎么做 | 组件文档 |
|---|---|---|
| 为什么这次会话倾向于查资料或诊断？ | 调用 `mind_signals` 查看匹配词和最近判断。工具的实际排列取决于宿主支持。 | [处境判断与编排](packages/dsh-agent-mind/README.md) |
| 限流后请求量先降后升，是否存在反馈回路？ | 把时间顺序和观测值交给 `clis_classify`。信息不足时可返回 `unknown`。需要比较干预方式时再调用 `clis_plan`。 | [CLIS 因果分析](packages/dsh-clis/README.md) |
| 应该测服务耗时，还是用户等待的总时间？ | 用 `meta_reframe` 重述问题、列出适用边界，再决定要采集的观测。 | [问题重审](packages/dsh-meta-framework/README.md) |
| 上次为什么选用这个存储方案？ | 用 `memory_search` 搜索主题或日期，再用 `memory_read` 打开命中的原文。使用 Web 界面时也可打开「心智管理」查看记忆和问题收件箱。 | [记忆管理](packages/dsh-memory-manager/README.md) |
| 哪些候选规则通过了检查？ | 用 `valve_metrics` 查看已评估、放行、跳过及其原因。将负向规则写入生效库前，须先取得用户对该规则的明确确认。 | [规则治理](packages/dsh-valves/README.md) |
| 怎样确认交付文件保留了输入的全部记录？ | 提供输入文件、预期输出及验收条件，用 `runtime_execute` 提交任务，再用 `runtime_status` 查看状态。通过只表示产物满足所选判据。 | [任务执行与验收](packages/dsh-execution-runtime/README.md) |

### 在架构页核对运行结果

打开「心智管理 → 架构」，查看数据流的近期活动，以及 R3 工单复检和核销写回的独立箭头。收件箱显示工单状态；图上的活动本身不证明完整闭环。

维护本仓库的团队可为执行运行时配置 `mainlineBuildRoot`，开启 `mainlineSourceWatch` 后，受管源码变更会触发构建检查。调用 `runtime_status` 查看最近任务 ID 和按实现版本统计的不同目标快照，再以该 ID 查询任务状态。样本达到门槛可形成待审候选；快照不等于独立任务，候选也不等于规则生效或目标达成。[构建配置与适用范围](packages/dsh-execution-runtime/README.md)

### 可选的 SAG-Wiki 正文检索

`memory_search` 检索本地记忆。如需跨项目文档检索，可另外安装 SAG-Wiki，在 SAG 中登记需要检索的目录并等待索引。DSH 的 `memory_sag` 通过本机 HTTP API 读取已索引正文，返回来源路径及可用行号。[SAG-Wiki 项目](https://github.com/Zleap-AI/SAG-Wiki) · [下载安装包](https://github.com/Zleap-AI/SAG-Wiki/releases/latest)

1. 让 DSH 进程能找到 `sag` 命令，或用 `SAG_BIN` 指向该命令。记忆插件加载时会尝试执行 `sag api start`。按 SAG 的说明创建 API 密钥，通过宿主进程环境变量 `SAG_API_KEY` 提供。[连接实现](packages/dsh-memory-manager/src/sag.js)
2. 在 DSH 会话调用 `memory_sag`，参数为 `{"action":"status"}`，核对返回的目录和索引状态。再以一段已知原文为 `query`，用 `paths` 限定其目录，回读返回路径核对命中内容。
3. 正文来自哪个文件，就按该文件的来源解释。运行时的 `runtime_knowledge` 另有知识域和版本要求，其内置 SAG 适配器在无法核实身份时会返回 `knowledge_identity_unsupported`。[运行时适配器](packages/dsh-execution-runtime/src/knowledge-sag.js)

## 架构与维护

六个组件通过宿主工具、事件和持久化数据协作。下图可用于从面板中的记录追到负责的组件。虚线标出可选、受配置约束或尚需人工批准的路径。查看单次会话时，`memory_read(kind=live_flow)` 提供近期观测，`memory_read(kind=graph_evidence)` 核对可关联的历史记录。[架构说明](docs/ARCHITECTURE-OVERVIEW.md)

<details>
<summary>展开组件交互图</summary>

```mermaid
flowchart LR
    U[用户输入] --> M[agent-mind 处境判断]
    M --> A[agent 选择工具]
    A --> C[CLIS 因果分析]
    A --> F[meta-framework 问题重审]
    A --> R[memory-manager 记忆管理]
    A --> V[valves 规则治理]
    A --> X[execution-runtime 任务验收]
    A -. memory_sag 正文检索 .-> K[SAG-Wiki]
    C -. 分类服务 .-> F
    C -. 事件回执 .-> V
    V -. 技术分类反馈 .-> C
    R -. 候选判定 .-> V
    V -. 已生效的负向规则 .-> R
    R -->|分层写入| D[记忆文件]
    D -->|读取原文| A
    V -->|巡检召回目录| D
    D -->|扫描与回读| H[memory_check]
    H -->|投递与复检| I[问题收件箱]
    I -->|按指纹读取| A
    A -->|记录处置| I
    I -->|摘要复检输入| H
    V --> L[决策账本与巡检报告]
    V -. 可选召回探针 .-> K
    X -. 按授权派发 .-> T[宿主工具]
    X --> S[运行记录与验收证据]
    S -. 聚合记录 .-> Q[跨任务修复候选]
    Q -. 需批准票据和宿主写入端 .-> V
```

</details>

记忆写入时，功能域结论正文 ≤ 900 字，概括 ≤ 110 字。「法」表示可迁移原则，归类要求 ≥ 2 个**无关**来源域。「道」表示上位命题，需从 ≥ 5 条法萃取，并检查论证和边界。记录被读取或被引用，可沿记录核对。若要判断它是否改善了业务结果，还需要独立的任务验收。[写入判据](packages/dsh-memory-manager/src/layer-gate.js)

<details>
<summary>查找记忆体检代号</summary>

### memory-manager · 29 条

| 报告中的代号 | 优先检查 |
|---|---|
| `R0` `R3` `R5` `R14` `R15` | 索引、摘要、重复与长度 |
| `R8` `R9` `R10` `R10e` `R13` `R16` `TEMP` | 功能文件、链接、历史目录及冷记忆 |
| `R18` `R19` `R20` `R20e` `R21` `R22` | 使用信号、共识、技能目录及敏感信息 |
| `R23` `R24` `R25` `R26` `R27` | 原则来源、道、账本与文件一致性 |
| `R28` | 待人工核对的蒸馏候选原文 |
| `F1` `F2` `F3` `F4` `F5` | 配置联邦记忆时的项目索引、来源与副本 |

</details>

开发时在各成员的源码目录修改，再从仓库根目录构建。`npm run build` 按[构建清单](packages/dsh-mind-system/build.manifest.json)生成合成包成员。`npm run verify-combined` 比对源码与产物，`npm run verify-readme` 核对文档中的工具与数值。要运行 `npm test`，先执行 `npm ci --prefix ./packages/dsh-meta-framework --workspaces=false --ignore-scripts` 安装独立成员的测试依赖。需要宿主集成检查时，将 `DSH_INSTALL_DIR` 指向真实 DSH 安装目录，并设置 `DSH_REQUIRE_HOST=1`。[测试入口](package.json)

## 许可与商业使用

合成包采用 MIT 许可证，允许使用、修改、再分发、再许可和销售。软件副本或实质性部分须附带原版权声明与许可声明，软件按现状提供。分发包含成员及第三方依赖的产品时，保留它们各自的声明。单独部署的 DSH、SAG-Wiki 和所选模型服务适用各自条款。[合成包许可证](packages/dsh-mind-system/LICENSE) · [CLIS 许可证](packages/dsh-clis/LICENSE) · [记忆管理器许可证](packages/dsh-memory-manager/LICENSE)
