# dsh-valves · 经验规则的审查与复核

## 为什么做这个

团队遇到两次相似故障后，可能想把「下次遇到这种情况就停下来检查」写进 DSH。`dsh-valves` 让你先试一条约束，看它命中了哪条规则，再决定是否让后续会话使用它。每次判定带有原因；生效规则、匹配次数和巡检报告可以分别查阅。

## 安装与第一次检查

按[仓库安装指南](https://github.com/Chandlersn/dsh-mind-system/blob/main/README.md)在目标 DSH 配置档安装合成包。它已启用 `valves`，并采用默认配置。打开新会话，请 agent 调用 `valve_metrics({})`，查看 `negative_store` 和 `thresholds`。`negative_store: "ok"` 表示规则库可读或尚未建立；`unreadable` 表示读取出错。[合成包装载配置](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-mind-system/cordis.patch.yml)

**试做一次不会新增规则的检查。** 例如，希望把「读文件前核对路径」这条原则（L1）落实成具体操作（L2）。在会话中请 agent 用以下参数调用 `valve_check`。`origin` 将演示与日常使用区分开来。

```json
{
  "direction": "down",
  "from": "L1",
  "to": "L2",
  "data": {
    "constraints": ["Check that the target file exists before reading it"],
    "origin": "verification"
  }
}
```

在默认层序、规则可读且没有命中时，应看到 `action: "allow"` 和 `reason: "concretized"`。把 `constraints` 改成 `[]` 再试一次，应看到 `deny`、`not_concretized` 和缺失项 `constraints`。已有关键词规则命中时优先返回 `negative_rule_hit`，`negative_rule_hits` 列出规则 ID。检查会尝试记账；要验证记录是否落盘，可核对存储目录中的 `mind-valves.jsonl`。[下行判据](src/predicates.js) · [存储实现](src/store.js)

## 从一次判断到一条规则

| 在 DSH 中调用 | 什么时候用，读哪些结果 |
|---|---|
| `valve_check` | `down` 检查约束与规则，`up` 审查支持候选的证据，`principle` 检查原则失效条件。`semantic` 给出复核标记；语义模型缺席时仍可做关键词检查。 |
| `valve_nominate` | 查 CLIS 重复失败的签名或提交判据素材。技能提名依赖对端提供的使用量汇总，缺少汇总时结果注明本次未查。调用方仍需提供可复核的成败证据。 |
| `valve_govern` | 提供待审原则列表，查看引用覆盖、反例及修改提议。日常样本不足时覆盖率可为 `null`。可选的采纳反馈按声明计数。 |
| `valve_confirm` | 用户明确确认具体规则及动作后，以稳定 ID 新增或修订负向规则，也可 `rollback` 到上一版、以 `sink` 将规则移出匹配并保留内容。写入前留快照，同一规则的自动回退次数有上限。 |
| `valve_metrics` | 查看 `evaluated`、`admitted`、`skipped`、原因分布和最近巡检。`missRate` 的分母是已评估数，分子是 `skipped`；无样本时为 `null`。`human_gate` 和 `downgrade` 也计入 `admitted`。 |

`accept` 或 `human_gate` 只描述此次裁决。**负向规则的写入需要用户对具体操作明确确认。** 宿主服务的确认、回退和沉底方法可自行签发写入许可。若将这些方法交给自动化调用，宿主须另外核实授权；账本中的 `human_confirmed` 标签无法认证真人身份。[宿主入口与权限边界](index.js)

## 配置、巡检与可选集成

在合成包 `id: valves` 的 `config` 下设置参数。例如，记忆使用自定义目录时，周检和季度巡检也应指向该目录。将示例路径替换成宿主可读的实际目录。

```yaml
config:
  patrol:
    enabled: true
    memoryRoot: /absolute/path/to/memory
```

- **阈值和存储。** 上下行判据的默认阈值全部暂定，可通过 `thresholds` 覆盖。默认写入宿主存储目录，也可指定 `storageDir`。`mind-negative-rules.json` 保存生效规则，`mind-rule-triggers.jsonl` 保存命中，`mind-patrol/` 保存报告。`last_patrol` 为 `never` 时，结合 `patrol_facts` 查看目录读取或定时器状态。[默认阈值](src/thresholds.js)
- **记忆与正文检索。** 判据单一实现指各写入端负责自己的门槛。记忆插件检查素材、层级和实际写入，阀门提供负向规则和准入记录。周检可使用宿主的 `patrol.recallProbe` 或 `patrol.recallSearch` 回调，也可使用记忆插件注册的 SAG 搜索。若你要核对索引中的段落，请先按根指南配置 SAG-Wiki 和待索引目录；缺探针时，召回状态为未知。语义检查另需宿主注入 `embedder` 函数，默认配置未提供。[记忆插件](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-memory-manager/README.md) · [SAG-Wiki 项目](https://github.com/Zleap-AI/SAG-Wiki)
- **CLIS 与蒸馏。** 可接收 CLIS 的技术事件供审阅。使用受治理的记忆发布流程时，需要运行时预登记的目标、发现组与独立验证组，再由阀门按版本核对产物和任务证据。仅在归因经可信宿主复核后，挑战才可暂停该版本的自动召回。[CLIS](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-clis/README.md) · [蒸馏准入实现](src/distillation-gate.js)

## 核对一次修复或采纳声明

| 工具 | 可以核对什么 |
|---|---|
| `valve_repair_events` | 分页读取已收到的运行时修复声明，取得同一条记录中的 `producerId` 和 `eventId`。缺库或不可读有单独状态。 |
| `valve_repair_identity` | 传这两个 ID，比较收件记录与宿主绑定的生产端记录。 |
| `valve_repair_artifacts` | 身份匹配后，重新读取受限工作区内的当前文件并比较哈希。 |
| `valve_repair_record` | 再次核对记录和文件，持久保存技术复核结果。相同结果可重复提交，冲突会被拒绝。 |
| `valve_repair_review` | 按同一对 ID 读回已保存的复核；若要知道文件此刻是否仍一致，重新检查产物。 |
| `valve_usage_correlation` | 传小写 UUIDv4 `correlationId` 比较记忆端和阀门端的对象、反馈类型和备注。两端分别读取，来源身份未经认证。 |

修复记录一致、文件当前字节一致、目标达成和用户采纳各需各自的证据。前两项可以用以上工具核对，单凭结果不能直接批准规则。[运行时手册](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-execution-runtime/README.md)

## 排错与已知限制

| 宿主健康探针 | 下一步 |
|---|---|
| `valves.ok` | 插件已挂载且工具已注册。用上面的两次检查验证实际裁决。 |
| `valves.not-loaded` / `valves.tool-missing` | 在目标配置档检查成员是否启用，并查看宿主装载日志。 |
| `valves.store-unreadable` | 检查存储目录权限和文件内容；无法读取规则时，有效的相邻下行检查转人工。 |
| `valves.thresholds-overridden` | 检查实际 `thresholds` 及装载日志；无效覆盖会回退默认值。 |

关键词可能漏掉同义表达，也可能命中无关文本。评估拦截准确率需要一组独立标注的案例。判断一次规则是否生效应核对写入结果，判断干预是否有效应核对任务产物。若需在源码副本中复验，可在仓库根运行 `npm test --prefix packages/dsh-valves`；宿主集成测试可通过 `DSH_INSTALL_DIR` 定位 DSH。[包脚本](package.json)

## 借鉴出处

阀门沿用 CLIS 同时报出已评估样本和跳过样本的记账方法，区分「进行了多少次检查」和「其中多少次被拒绝」。具体应用到每个层级的条件和可复核字段见[判据实现](src/predicates.js)及[CLIS 指标说明](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-clis/README.md)。
