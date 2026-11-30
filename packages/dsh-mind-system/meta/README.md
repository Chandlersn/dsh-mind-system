# dsh-meta-framework · 在 DSH 中重新审视问题

当团队几次调整扩容阈值，服务延迟仍会反弹，可以先问“我们试图降低的是平均延迟，还是扩缩容期间的峰值？”`meta_reframe` 帮助 agent 整理问题定义、适用边界、成功条件和候选方向。它的定位是“诊断工具，不是决策工具”。

## 安装与第一次调用

按[仓库安装指南](https://github.com/Chandlersn/dsh-mind-system#从源码安装)准备依赖、安装合成包，在目标配置档启用 meta 成员。独立使用本包时，在仓库根目录运行 `npm ci --prefix ./packages/dsh-meta-framework --workspaces=false --ignore-scripts`，再将本包目录添加到目标配置档。独立包要求 Node.js ≥22，宿主需提供 `tools` 服务。CLIS 分类服务可选，每次调用时重新查找。

让 agent 调用 `meta_reframe`，传入下面的参数。只填 `description` 也能获得通用诊断。

```json
{
  "description": "为什么改变扩容阈值后延迟仍会反弹？",
  "context": "扩容后延迟暂时下降，随后的负载下降又触发缩容。",
  "q1": "no", "q2": "yes", "q3": "no", "q4": "no"
}
```

`q1` 问两个因素是否互为定义且无先后，`q2` 问是否延迟互相影响，`q3` 问是否严格先后且不可逆，`q4` 问是否多种结构共存。各项接受 `yes`、`no`、`unknown`。示例在本仓库 CLIS 分类器可用时返回 `answered: true`、`causal_type: "cyclic"`。这个类型反映四问作答，实际的延迟与扩缩容时间仍需从业务数据核实。

## 怎样读诊断结果

| 你想知道什么 | 查看字段 |
| --- | --- |
| 问题是否换了定义？ | `original_definition` 保留原描述，`reframed` 为新定义，维持原定义时为 `null`。结合 `redefine_reason` 阅读。 |
| 哪些观测能检验它？ | `boundary_declaration` 声明适用范围，`success_criteria` 列出成功条件，`forbidden_actions` 列出限制。 |
| 有什么方向可比较？ | `candidates` 按排名最多给出三项。可对照 `path_id`、`source`、`score`，以及匹配度、预期效果、副作用风险和执行成本。评分来自策略规则。 |
| 能否稍后复查？ | `trace.written` 为 `true` 时按 `trace.path` 打开 JSON。`selected_path` 保存排名第一的候选，`execution`、`change` 均为 `null`。 |

每次完成诊断都会尝试写轨迹，含问题定义与边界。可在 DSH 宿主进程设置 `META_FRAMEWORK_TRACE_DIR` 指定存储位置，默认在宿主工作目录的 `data/meta-traces` 下。写入失败时仍返回诊断，并用 `trace.error` 说明原因。[工具输出与轨迹实现](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-meta-framework/src/tools.js)

## 排错

| 现象 | 怎样区分原因 |
| --- | --- |
| `causal_type` 为 `null` | 先看 `answered`。四问不齐时，`answers_submitted` 报已给项数，`answers_missing` 列出待补项。 |
| 四问齐全，仍无类型 | `clis_available: false` 时检查 `clis_unavailable_reason` 和 CLIS 条目。服务可用时读 `note`；返回 `unknown` 表示作答不足以定类，当前依赖会保留 `clis_used: true`。调用失败或类型越界时 `clis_used` 为 `false`，`off_contract_type` 可保留越界值。 |
| 会话里找不到工具 | 查看宿主日志和探针 `meta-framework.not-loaded`、`meta-framework.host-root-missing` 或 `meta-framework.tools-unavailable`。需要显式定位宿主时用 `DSH_INSTALL_DIR`。 |
| 工具注册后执行失败 | 查看工具返回的 `reason`、`hint` 和探针 `meta-framework.execution-failed`。`meta-framework.classifier-missing` 表示分类服务不可用，通用诊断仍可运行。`meta-framework.ok` 的消息会区分执行成功和尚无执行记录。 |

## 相对上游的取舍与已知限制

插件按 `redefine → customize → select` 调用 `@causal-layers/meta-framework`。上游 D11 的三个因果样例覆盖循环、对偶与嵌套，类型 3/3 判对，使用占位执行器时均进入 `human_gate`。这是限定样例的观测，无法据此估计新任务的准确率。DSH 入口在选出候选后结束；继续实施和测量需要相应的业务工具。[DSH 入口与上游设计依据](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-meta-framework/index.js)

**什么时候该重新评估这些限制？** 当你有可执行且可测量结果的领域操作时，可用真实任务比较候选排序和执行结果。另一个真缺口涉及插件间调用。需要宿主服务 `META_FRAMEWORK_SERVICE` 的插件目前无法通过本包装器取得它；此入口只注册 agent 工具。

在仓库根目录运行 `npm --prefix packages/dsh-meta-framework test` 验证返回值、轨迹写入和分类器异常。分类规则测试会逐项核对四问的全部 81 种作答组合。[规则对照测试](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-meta-framework/test/clis-rule.test.js)
