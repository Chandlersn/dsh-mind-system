# dsh-agent-mind · DSH 工具选择提示

当同一会话里既能查记忆、搜资料，又能诊断故障时，`dsh-agent-mind` 帮助 agent 根据用户当前的问题选择工具。它向系统提示加入 `mind:orchestration` 分节，并提供只读工具 `mind_signals`，让你查看当前实例识别了哪些词、判到了哪种处境。

## 为什么做这个

“上次为什么选这个依赖？”适合查项目记忆，而“调了三次阈值，延迟还是反复升高”适合先检查因果关系。插件分别将这些线索归入 `recall` 和 `diagnose`。另外两类是有明确动作的 `execute` 和需要外部事实的 `retrieve`。没有足够线索或多个意图难分时，插件保留 `unknown`。

适合需要了解 agent 如何理解请求、或想检查领域插件的词表是否已接入的用户。不适合要求强制按指定顺序调用工具的流程。当前 DSH 的工具声明由 provider 提供，提示装配事件没有可重排的工具列表。

## 安装与第一次检查

按[仓库安装指南](https://github.com/Chandlersn/dsh-mind-system#从源码安装)将合成包装入目标 DSH 配置档，使用其中的 agent-mind 成员。独立使用时也可以在同一安装步骤选择本包目录。插件需要宿主提供 `systemPrompt` 和 `tools`。

在会话中发送“上次约定的依赖版本是什么？请调用 mind_signals 展示这条请求命中了哪些词。”工具参数为 `{}`。用同一条消息触发检查，避免下一条请求本身成为最近一次判断。返回值中可查看以下字段。

| 字段 | 怎样读 |
| --- | --- |
| `signals`、`builtin`、`external_owners` | 当前已登记的信号、内置信号数与外部贡献者。示例里的“上次”“约定”属于 `need-prior`。 |
| `current_situation`、`diagnosis.decision` | 查看处境、`hits` 和 `reason`。`no-signal` 表示有输入但词表未命中，`ambiguous` 表示候选接近，`nothing-actionable` 表示处理后缺少可判断的内容。 |
| `diagnosis.guidance` | 记录兼容宿主上实际观察到的装配工具列表变化。当前宿主可看到处境判定和空的 `guidance` 同时出现。 |
| `diagnosis.observed.followed` | 提供引导后，观察到调用对应工具族时为 `true`，只调用了其他族时为 `false`。缺少引导或调用观测时为 `null`。 |

## 信号覆盖与分类准确率

默认采样将非空输入的判定写入 DSH 数据目录的 `storages/mind-dispatch-samples.jsonl`。`trend` 可用来看词表覆盖情况。`benchmark` 使用能从每日记录提取的用户原话。要估算分类准确率，需要另有标注且独立的样本。

未命中或歧义样本可附带 `digest`。采样器替换能识别的路径、URL 和凭据等，再截断过长文本，简短片段可能保留原话。需要关闭新增采样时，在启动 DSH 的环境中设置 `DSH_MIND_SAMPLING=0`。[采样实现](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-agent-mind/src/sampling.js)

## 外部信号与已知限制

领域插件通过 `mind/register-signal` 提交信号名、贡献者、目标处境、词表及可选权重等。比如 CLIS 会贡献 `clis-causal`。能否收到广播取决于装载顺序，可在 `external_owners` 与 `signals` 中核实。匹配使用词表和反例词，引号、否定和条件表达会影响判定，新的措辞仍可能漏判。[信号词表与匹配规则](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-agent-mind/src/dispatch.js)

插件从 `agent/inbox/claimed` 接收用户输入。老宿主缺少此事件时，使用 `agent/pre-step` 兜底，首步判定可能滞后一拍。兼容宿主上保留全部工具及核心工具位置；延后载入标记默认关闭，`DSH_MIND_PARK=1` 的效果依赖宿主和模型适配器。[装配与诊断入口](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-agent-mind/index.js)

## 排错与探针

| 探针代号 | 检查内容 |
| --- | --- |
| `mind.not-loaded`、`mind.section-missing` | 查看插件是否激活、宿主是否提供系统提示服务。 |
| `mind.orchestration-missing`、`mind.event-status` | 查看监听器能否接入，以及本实例是否收到过用户消息或使用过兜底事件。 |
| `mind.dispatched`、`mind.no-signal` | 最近一次判定是否识别到处境。 |
| `mind.signals`、`mind.signal-from-<owner>` | 当前登记的信号数量及贡献者。 |
| `mind.trend`、`mind.benchmark` | 可读取的采样趋势与每日记录中的信号覆盖。 |
| `mind.guidance-issued`、`mind.guidance-withheld` | 是否实际提供了工具排列引导。 |
| `mind.guidance-followed`、`mind.guidance-not-followed`、`mind.guidance-unobserved` | 提供引导后的工具调用是否属于对应工具族，或缺少调用观测。 |
| `mind.ok` | 探针的正常状态。验证工具可用性可在目标会话实际调用 `mind_signals`。 |

在本包目录运行 `npm test` 检查匹配、采样和诊断。在设有 `DSH_INSTALL_DIR` 的开发环境中，另可运行 `node scripts/verify-assembly.mjs` 对实际宿主检查提示装配。当前宿主通过分节注册与卸载检查，但工具列表由 provider 持有，因此脚本的三项重排断言失败并以非零状态退出。[宿主验证脚本](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-agent-mind/scripts/verify-assembly.mjs)
