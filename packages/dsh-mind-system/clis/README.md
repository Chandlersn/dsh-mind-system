# dsh-clis · 在 DSH 中分析反复出现的问题

## 为什么做这个

扩容后负载下降，几分钟后缩容又让负载升高。单看一次下降，很容易把它当成调整成功。CLIS 让你明确两个因素的时间顺序和影响方向，按四项作答给出结构判断，再比较这一结构下值得尝试的路径。对于多个插件同时报错的情况，它还能汇总本轮实际检查的插件及发现来源。

## 安装并试一次分类

按[仓库安装指南](https://github.com/Chandlersn/dsh-mind-system#从源码安装)在目标 DSH 配置档中启用合成包，即可使用其中的 CLIS。单独使用时，可选择本包目录；独立包要求 Node.js ≥22.13。装载清单依次注册分类、策略、反馈、编排和工具条目，默认均为 `config: {}`。[独立包装载清单](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-clis/cordis.patch.yml)

让 agent 调用 `clis_classify` 并传入下面的参数。

```json
{
  "description": "扩容使负载下降，负载下降又延迟触发缩容。",
  "q1": "no", "q2": "yes", "q3": "no", "q4": "no"
}
```

示例返回 `causal_type: "cyclic"`，`judgment_basis` 给出触发的规则。这个结果来自你的作答。若要验证真实服务存在回路，还需要对照负载、扩容与缩容的时间记录。

| 作答项 | 要判断的关系 |
| --- | --- |
| `q1` | 两个因素同时成立、互为定义且没有先后。 |
| `q2` | 两个因素之间有带延迟的相互影响。 |
| `q3` | 一个因素严格先于另一个，且过程不可逆。 |
| `q4` | 系统中有多种因果结构并存。 |

各项均可填 `yes`、`no` 或 `unknown`。前三项中唯一肯定的作答依次对应 `structural_duality`、`cyclic` 或 `unidirectional`。`q4` 为 `yes` 或前三项有多个肯定时返回 `nested`，四项均无肯定时返回 `unknown`。

## 比较两条规则能解释哪些观测

以“目录里可见的技能现在能否交付”为例。用 `clis_bridge_explore` 提交两条假设，一条只看目录，另一条也检查来源当前是否获准。可选的 `frame` 记录观察者 `observer` 和判定条件 `criterion`。例如观察者为“宿主调用入口”，判定条件为“本次调用交付了指定版本的正文”。每个案例用 `evidence_ref` 指向对应记录。

- 在发现组提交目录状态相同、实际结果不同的两例，检查仅凭目录能否预测交付结果。
- 将旧假设的 ID 填入 `baseline_id`。发现组打平时，用标记为 `selection` 的单列案例比较基线并选出候选。
- 用另外的 `validation` 案例检验选出的候选。覆盖来源暂停时的改判和来源获准时保留的交付结果，并记录候选预测错误的案例。
- 报告比较调用方提交的预测和观测。要验证规则已被采用，还需后续任务读取该版本的记录；要验证效果，还需核对预先约定的任务结果。

## 从结构判断到结果回填

| 工具 | 何时调用，读哪个结果 |
| --- | --- |
| `clis_classify` | 先判结构。除类型与依据外，还可读 `bridge_context` 中需要复核的中间环节。 |
| `clis_plan` | 用同一组描述与四问比较策略，查看 `paths` 中各条候选的评分、步骤与可执行状态。用 `forbidden_actions` 排除指定动作。 |
| `clis_run` | 记录首次判断，或关联上一次尝试的实际结果。查看 `problem_key`、`actions`、`history` 和 `event`。 |
| `clis_bridge_explore` | 提交 2–4 个假设与最多 24 个案例。用发现组筛选，打平时可用选择组和基线决胜。`candidate_supported` 要求选定的候选通过独立验证组。 |
| `clis_event_feedback` | 将同一次运行的 `event.producerId` 和 `event.eventId` 传为 `producerId` 和 `eventId`，查询该事件的技术消费状态。 |
| `clis_probe` | 查看本轮插件覆盖和发现，支持用 `only` 精确筛选来源 ID。 |
| `clis_metrics` | 查看重复失败提示的记录、跳过原因和后续调用。可单独运行内存自检。 |

例如，用上面的扩缩容描述调用 `clis_run`，加上 `last_outcome: "not_tried"` 建立基线。独立实施一次获授权的调整并观测负载后，再用相同的描述与作答调用，传 `last_outcome: "achieved"` 或 `"failed"`，并在 `last_detail` 写明实际变化。历史键取决于规范化后的描述及四项作答。

`actions.observed` 是需要采集的观测，`actions.blocked_writes` 是被拦下的写动作。`allow_writes` 按动作名放行内置执行器的回执；这个执行器没有连接你的服务去读取负载或更改容量。`signal_type` 描述本轮规划，业务效果取决于实际观测。运行历史保存在 DSH 数据目录的 `storages/clis-history.json`。`event.status: "persisted_pending"` 表示事件已写入 `storages/clis-events.sqlite`；`persistence_failed` 时查看事件错误。

## 情境适配输入

`checkCausalChainIntegrity` 由 `dsh-clis`、`dsh-clis/strategy` 和 `dsh-clis/strategies/causal-chain-integrity` 导出，是函数接口，不是注册工具。可在原有 `bridge_evidence` 中传入 `context_adaptation`：

```js
context_adaptation: {
  from_context: 'production',
  to_context: 'delivery',
  adaptation: { status: 'required', evidence_ref: 'case:1', missing_intermediate: 'approval' }
}
```

两端情境不同且证据表明需要适配时，返回 `context_construct_first` 和非空 `missing_intermediate`；已完成适配可声明 `status: 'complete'` 与非空 `evidence_ref`。两端相同无需 `adaptation`。传入对象但情境或必要的适配证据缺失时阻断；省略整个对象沿用原判定。已有 `blocked`、`construct_first` 和未展开环节的阻断优先，输入及证据引用均为调用方声明，引用本身不验证事实。

## 重复失败提示与指标

插件注册提示段 `clis-causal-reasoning`，并经 `mind/register-signal` 广播领域信号 `clis-causal`。另一个监听器检查工具失败；同一 agent 的同一工具在 10 分钟内至少两次出现相同失败签名，且通过错误过滤与冷却检查，才可能收到诊断提示。

让 agent 调用 `clis_metrics`，参数为 `{"window_days":7}`。假设 `hinted = 2`、`adopted = 1`、`skipped = 6`，则提示后匹配到调用的比例 `adoption_rate` 为 1/2，记录中跳过的比例 `miss_rate` 为 6/8。`adopted` 按同一 agent 在提示后 30 分钟内调用 `clis_classify` 或 `clis_run` 匹配。分母为零时对应比例为 `null`。可用 `skipped_by_reason` 查看门槛、冷却或订阅错误。判定哪些失败确实应该提醒，需要另外标注样本。

普通汇总扫描 `storages/clis-interventions.jsonl`，最多处理前 10,000 条非空行再按时间筛选。`{"probe_self_test":true}` 只返回当前作用域的合成自检，适合检查工具注册与探针处理路径。

## 插件监督与排错

自动层从宿主 loader 可见的条目检查装载状态、模块形式与依赖。提供领域探针的插件可导出 `healthProbe.probe()`，或通过 `clis/register-probe` 登记探针；探针返回插件名、状态与发现列表。运行 `clis_probe({})` 后，先看 `supervision.supervised` 是否大于零，再读 `probed`、`probe_errors` 与按代号分组的 `evidence`。

| 现象 | 检查位置 |
| --- | --- |
| 会话里没有 CLIS 工具 | 在目标配置档检查 `clis-tools` 条目、四个服务条目及宿主的 `tools`、`systemPrompt`。 |
| 返回 `status: "ok"`，没有发现 | `supervised = 0` 表示本次未检查任何来源。`structural_only` 中的条目只有装载信息覆盖。 |
| 同轮多个插件有发现 | 用 `evidence[].plugins` 定位来源。单轮检查缺少时间与关系证据，`analysis.causalType` 在有发现时为 `unknown`。当前不追踪跨轮处置，详情见 `history_status`。 |
| 事件已有反馈 | 反馈可说明技术处理进度。`humanAdoption` 与 `principleAttribution` 仍为 `unknown`，`governanceEligible` 为 `false`。 |

## 借鉴出处与已知限制

四问与策略族借鉴系统论中的反馈、延迟、阻尼和上游条件。策略按固定规则排序，桥接探索依据调用方提交的观测与预测。复核中间环节可使用包导出 `dsh-clis/strategies/causal-chain-integrity`；涉及正式记忆索引的验收流程见[记忆管理说明](https://github.com/Chandlersn/dsh-mind-system/tree/main/packages/dsh-memory-manager)。

在仓库根目录运行 `npm --prefix packages/dsh-clis test`，可检查工具入口、桥接分类和事件存储。[入口与工具实现](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-clis/index.js) · [事件存储测试](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-clis/clis-event-store.test.js)
