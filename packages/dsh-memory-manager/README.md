# DSH 记忆管理器

简体中文 · [English](README.en.md)

团队换人维护离线部署时，通常能找到上次用的命令，却难以知道当时为何固定某个版本、用什么样本验过、哪些条件后来变了。记忆管理器让 DSH 把这些决定按功能域保存在本地 Markdown 中。下一次会话可以从索引摘要找到原文，再决定是否沿用。使用同一记忆根的项目共享这些材料，项目专属的结论宜写明项目名和适用条件。

## 安装与首次验证

1. 按[仓库安装指南](https://github.com/Chandlersn/dsh-mind-system/blob/main/README.md#从源码安装)准备 DSH、构建合成包并安装到实际使用的配置档。合成包已经包含此插件，同一配置档启用一份即可。
2. 如需自定位置，在[合成包配置](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-mind-system/cordis.patch.yml)中找到 `id: memory-manager`。`memoryRoot` 指向记忆目录，默认是 DSH 主目录下的 `memory/`。`skillRoot` 单独指定宿主技能目录。使用实验笔记面板时，将 `collideRoot` 指向自己的目录。
3. 在该配置档新开会话，请 agent 调用 `memory_read`，参数为 `{"kind":"index"}`。返回的 `path` 应指向预期目录中的 `MEMORY.md`。已有索引时可从 `content` 核对摘要，首次使用且索引尚未创建时会得到 `found: false`。如果会话找不到工具，检查该配置档的插件启用状态及宿主给出的重启提示。

## 三个实际用法

**接手已有决定。** 例如要回答“上个月为什么给离线部署固定版本？”，请 agent 用 `memory_search` 搜 `{"q":"离线部署","after":"2026-04-01","before":"2026-04-30"}`，把日期换成实际区间。结果给出文件、行号、片段和归属日期。若命中 `functions/offline-deploy.md`，再用 `memory_read` 传 `{"kind":"function","name":"offline-deploy"}`，引用原文中的适用环境和验收依据。归属日期可能来自文件修改时间，判断决定发生的时间要以正文为准。

**让下次交接有据可查。** 工作结束后，在当日日记中选记条件、结论和可复核的结果。日后围绕同一主题，读取至少三个不同日期的真实记录，允许跨周选材。用 `memory_write` 提交 `feature`、`title`、`summary`、`sources` 和 `sourceReason`，用 `verification` 记录验收依据，用 `currentState` 概括当前做法。查看回执的 `selfCheck` 并按功能名读回正文。主题稳定后，用 `memory_index` 传 `zone: "functions"`、同一 `name` 和一行 `summary`。在新会话读索引，确认对应行能带你回到正文。只有一两天素材时，工具接受带具体理由的 `cadenceException`，类别为「用户显式要求」「当日踩坑因果」「安全约束」，格式是 `类别：理由`。零个可读素材日会被拒绝。

**处理过期交接说明。** 调用 `memory_check` 查看代号和文件位置。`R3` 提示文件头摘要过期，`R5` 提示已有文件缺索引行，`R10` 提示链接问题。用 `memory_inbox` 查询 `{"action":"list","statusFilter":"open"}`，打开指向的原文。修正过期摘要后，在默认记忆根用 `memory_check` 传该 R3 工单的 `fingerprint`，查看复检是否核销该工单。其他工单按各自证据确认状态。Web 记忆面板也可浏览条目及待处理问题。

## 可选：用 SAG-Wiki 检索项目正文

`memory_search` 可以直接搜索本地记忆。需要从项目手册、设计文档等其他目录返回原文段落时，再配置 SAG-Wiki。[官方项目](https://github.com/Zleap-AI/SAG-Wiki) · [官方下载安装包](https://github.com/Zleap-AI/SAG-Wiki/releases/latest) · [官方 CLI 指南](https://github.com/Zleap-AI/SAG-Wiki/tree/main/npm/sag)

1. 可用 `npm install -g @zleap-ai/sag` 安装 CLI。在准备纳入检索的目录中运行 `sag add`，然后用 `sag list --json` 核对该目录的索引进度。需要检索多个目录时逐个登记。
2. 运行 `sag api key create --name "DSH"`，把生成的本机 API 密钥通过环境变量 `SAG_API_KEY` 提供给启动 DSH 的进程。Windows 也可将单行密钥保存在 `%APPDATA%/com.sag.desktop/api-key`。密钥应保存在记忆目录以外。插件的 fast 检索需要这把 API 密钥，无需模型密钥。
3. 运行 `sag api start`，用 `sag api status --json` 查看服务状态。插件加载也会尝试启动服务，可用 `SAG_BIN` 指定 CLI 路径。适配器读取本机 API 端口配置，默认地址为 `http://127.0.0.1:24681`。[连接实现](src/sag.js)
4. 在 DSH 调用 `memory_sag`，传 `{"action":"status"}`，核对 `apiRunning` 和 `roots` 中的路径。再用 `{"query":"文档中的独特短语","limit":3}` 检索，换成已知文件中的短语。检查 `hits` 的路径和可用行号，打开原文件核实上下文。可用 `paths` 限定绝对目录，用 `exclude` 排除整个目录。`hostElapsedMs` 是宿主观测耗时，`elapsedMs` 是 SAG 报告的引擎耗时。

遇到 `no_key`，检查 DSH 进程是否能读取密钥；`http_401` 表示服务拒绝认证；`network` 或 `timeout` 时检查服务与端口。成功返回零段时，核对根目录、索引进度及搜索范围。要核对单个记忆文件，在 `status` 参数中同时给 `file` 和原文特有的 `phrase`。未命中时，收录状态仍待核实。

## 记忆放在哪里

```text
memory/
├── YYYY-MM-DD.md          当天的一手材料
├── month/YYYY-MM.md       月归档，每月一份，按日期查阅日记录
├── functions/<area>.md    某功能的当前做法、依据及按日标注的结论
├── insights/<theme>.md    附来源与适用边界的原则
├── dao/                   正式命题，候选另放 _candidates/
├── capabilities/          外部工具的调用方式及前提
└── MEMORY.md              索引、共识及环境常量
```

```text
第 0 层  日记及归档
   ▼ 读相关素材日，综合共同结论
功能域 → 有跨域依据时提炼原则 → 多条原则共同支持时提出命题
   ├─ 稳定主题 → 一行索引 → 下次会话回查原文
   └─ 可重复执行的步骤 → 宿主技能候选包
```

| 层级 | 应放入的内容 | 放错层的反例与处理 |
|---|---|---|
| **器** | 指向主题正文的一行索引与面板入口 | 把完整部署手册塞进索引行。步骤应回到功能正文或技能包。 |
| **术** | 怎样重跑某项工作，依据和前提是什么 | 同一原则在多个功能文件中反复复制。核实共同依据后再提炼。 |
| **法** | 在哪些场景可以套用一条原则，何时会失效 | 一条“原则”只能按固定命令执行。将它降回具体操作。 |
| **道** | 从至少五条不同的现有原则共同推导的命题 | 一次选型经验只支持该项目的决定。保留在功能域。 |

功能域与索引的组织借鉴了 [lantern 的 memory-function-org 技能](https://github.com/Chandlersn/lantern/tree/main/skills/memory-function-org)。

## 工具与可核对的产物

| 工具 | 操作与可观察结果 |
|---|---|
| `memory_read` | 读取索引、指定主题或某日日记，核对原文。 |
| `memory_search` | 按关键词和日期查找带文件位置的片段。 |
| `memory_sag` | 搜索已登记目录的段落，或查看各根目录和文件的收录情况。 |
| `memory_write` | 把多次工作中得出的结论写入功能文件，回读确认。 |
| `memory_index` | 为已有的功能或原则更新索引行，供下一次检索。 |
| `memory_insight` | 将带来源的可迁移原则写入 `insights/`。 |
| `memory_dao` | 将由多条原则推导的命题存为候选或正式条目；正式命题的索引需另行登记。 |
| `memory_capability` | 按名称查阅外部工具的安装前提、用法和已知限制。 |
| `memory_skill` | 把可复用步骤写入宿主技能候选包，默认位于 DSH 主目录的 `skills/`。 |
| `memory_distill_review` | `list` 返回候选、素材版本及原文位置。核对原文后可提交 `review`，按同一版本查询 `receipt`。 |
| `memory_cycle` | 真实任务开始前 `begin`。完成读取与改动后用 `report` 找到调用 ID，再用 `checkpoint` 回读文件并取得绑定该版本的复核问题 ID。 |
| `memory_usage` | 按时间窗口汇总读取和调用方声明的认可、纠正。可查线索及计数。 |
| `memory_check` | 体检返回相应的规则代号（R0–R28）和问题位置。 |
| `memory_inbox` | 按状态或指纹查找问题，查看处置记录。 |
| `memory_fold` | 把较早的功能块压缩为带日期的摘要，`keep` 指定保留多少个最近块。 |
| `memory_federation` | 配置 `federation.root` 和 `projects` 后，`sync` 汇集各项目的索引副本，`check` 检查副本及链接。 |
| `memory_retention_inventory` | 返回记忆根与默认宿主存储中指定类别的文件数、字节数，以及不可读或范围未知标记。 |
| `memory_rename` | 改名和合并暂停，有效请求在写入前返回 `safe_rename_unavailable`。 |
| `memory_delete` | 下层条目删除暂停，有效请求在写入前返回 `safe_delete_unavailable`。 |

## 蒸馏治理试点

需要按任务验收某项结论后再发布时，可让单个功能域进入试点。该流程依赖配套运行时和阀门服务。

1. 用 `memory_distill_review` 的 `list` 找到候选与 `materialVersion`，阅读它列出的源文件行段，对同版材料提交 `review`。
2. 用 `memory_write` 提交该版完整素材日期，把版本填入 `distillVersion`。保留回执中的 `candidate`、`materialVersion`、`artifactSha256`。
3. 宿主须预登记带目标的任务和包含发现组、验证组的探索计划。运行时用 `inputs.distillationUse` 绑定同一产物，执行任务并记录验收结果。首次发布时，用 `memory_index` 提交与草稿相同的 `summary`，在 `distillEvidence` 中附上回执的三个字段、计划 `explorationId` 及通过验收的 `validationTaskId`。
4. 后续任务若发现反例，用 `memory_distill_review` 的 `challenge` 提交同一候选、版本及任务 ID。验收判据有分歧时会报告分歧。两套判据均失败、文件证据可回读且宿主确认归因时，可暂停该版本的索引召回与自动 SAG 注入。原始材料仍可直接读取。

## 已知限制

- 默认关闭用户消息自动采集。手工写日记应先筛选和脱敏；文件的可读性不能验证作者身份。自动月归档暂停，已有月归档仍可读取。
- 召回提示受相关性、时间和文本预算约束。需要引用某个结论时直接回读文件。搜索结果、使用计数和复核回复各自只说明被检索、记录或回复过，实际采用和任务效果需要独立证据。
- 普通 Markdown 技能仍可创建、阅读和修订。对于逐行文本处理，`memory_skill(crystallize)` 可附 `program`，由宿主按顺序执行 `trim-lines`、`sort-lines`、`unique-lines`。重复行有意义时应省略 `unique-lines`。
- 宿主在运行时的 `skillTasks` 配置中预先登记 `taskRef`、候选 `name`、用例 `input` 和期望输出的 `expectedOutputSha256`。调用 `runtime_run({taskRef})` 后，可用 `memory_skill({action:'review',name})` 查看该版本的任务结果和缺少的发布条件。修改程序后应重新运行登记的用例。一次验收只覆盖该输入与预期输出。
- 体检和盘点都受可读范围限制。盘点标记未知时计数是下界，而且不覆盖运行时 SQLite/WAL 和系统缓存。具备合规留存或审计要求的团队需要独立的备份和核验机制。

[工具与配置源码](server.js) · [插件测试](https://github.com/Chandlersn/dsh-mind-system/tree/main/packages/dsh-memory-manager/tests) · [MIT 许可证](LICENSE)
