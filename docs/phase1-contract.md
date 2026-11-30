# 阶段 1 开工契约 · v1

阶段 1 接受三项裁决：L0 仅提名并检查票据；停用 `low_confidence`；元评估是每一次异常分析的强制前置，包括 `execution_error`。实施从异常冻结到分析调用之间的元评估入口开始。四份契约由成员包 `dsh-execution-runtime/contracts` 导出；调用方使用同一份路由函数和字段定义。[契约源码](../packages/dsh-execution-runtime/src/phase1-contract.js) · [公共入口](../packages/dsh-execution-runtime/src/contracts.js)

## 1　异常与元评估路由

检测器先冻结当前步骤。执行返回失败触发 `execution_error`；本地验收器判越界触发 `result_out_of_bounds`；同一子目标连续三步无推进触发 `no_progress`；命中登记的错误码触发 `known_error_pattern`。同一步多项命中只建一个 case，主因优先级为已知错误码、执行失败、本地验收失败、无进展，其余留本地。预算超过 80% 只记录，预算耗尽终止；副作用未知进入 `reconciling`。Jev 拒选、超时或协议错误保留决策原因并冻结，不能伪造成上述四类执行异常。Jev 的结果建议不能覆盖独立验收结果。

三问均为风险极性。Q1 是否缺少可核验证据？Q2 是否只重复默认框架且缺少独立依据？Q3 用独立规则或另一框架校验，判断是否改变？答案为 true、false 或 null（未能判断）。三问评估的是对异常的解释；即使工具报错，也要核对该错误支持哪项判断。

| 条件（优先匹配） | 动作 | 分析器调用 |
|---|---|---|
| 高风险或权限要求人工 | human_review，保持冻结 | 0 |
| 三问全 false | pass，先查已批准且版本匹配的模式 | 命中 0；未命中且预算允许至多 1 |
| 已用过一次重评且仍有 true 或 null | human_review | 0 |
| Q2 或 Q3 为 true | re_attribution，更换有证据出处的解释，重评一次 | 0 |
| 其余存在 true 或 null | downgrade，标记未验证，只读取证后重评一次 | 0 |

用 `phase1MetaRoute` 决定动作。每个 case 共用一次取证或重新归因后的重评机会。集成时持久绑定 caseRef、checkId、已用机会和分析预约；重启不能重置配额。验收应观察实际分析 transport 调用数、通过后模式命中数及各分支分母。进入分析器的异常占比由实测确定。

### 桥接复核

调用方将提议放在 `task.inputs.bridge`。`from_axis` 和 `to_axis` 组成有序对，`existing_bridges` 列出当前已有的桥接。`bridge_context` 可直接使用分类器输出。`bridge_evidence.path` 表示含两端的完整有序路径，`known_axes` 仅列出已知轴。单向链通过 `bridge_evidence.irreversible.status` 区分 `none`、`unresolved` 和 `identified`，最后一种还需提供 `axis` 及其路径证据。

三问得出 `route` 后，桥接复核按 `manual`、`high_risk`、`history_failure`、`first_bridge` 的优先顺序选择一个触发原因。历史取同一工作区及作用域内相同方向的其他案件，默认一宗 `blocked` 或 `construct_first` 即触发。未触发时 `bridge_check.checked` 为 `false`，`result` 为 `skipped`。调用方可显式设置 `force_bridge_check: true`。

`bridge_check_result` 保存策略裁决，跳过时为 `null`。桥接受阻、需要先构造中间环节或因果类型误判时，`action` 为 `human_review`，其余情况沿用 `route`。检查与人工冻结在同一次 SQLite 事务中提交。若裁决为 `construct_first`，运行回执的 `analysis.bridgeExploration` 提供带 `caseRef` 和 `checkId` 的对照问题，可使用 `clis_bridge_explore` 核对发现组和验证组。接入 valves 后还会写入简要裁决，使用 `taskId`、`caseRef` 和 `checkId` 对照两处记录。

## 2　对象、层号与来源

层号表达治理坐标。对象种类和来源决定证据资格，存储路径只用于定位。`phase1Objects` 是对象类型闭合枚举。

| 对象种类 | 坐标 | 计数规则 |
|---|---|---|
| execution_attempt、verification、repair_settlement | L3 | 绑定 taskId、attemptId、来源和版本；有独立验收的已结算结果才可进入相应分母，同任务重试不增加独立任务数。 |
| capability_entry、retrieval_index、daily_material、usage、declared_feedback、function_digest | null | 定位材料或提名线索；其中 function_digest 是记忆系统的术，可作提法材料。阅读、曝光和跨日数不得计为运行成功。 |
| skill_candidate、repair_candidate、approved_skill、approved_repair | L2 | 候选与正式版本分别识别；生效需相应授权。 |
| criterion、axiom | L1、L0 | 使用来源及版本绑定的正式定义，上行只跨相邻一层。 |

同一事故允许关联原动作失败与修复结算。两种候选保留独立签名与票据。禁止候选至少需要两次独立失败，修复候选门槛见[融合计划第 7 节](DUAL-LOOP-INTEGRATION-PLAN.md#7-跨任务回写与既有记忆融合)。阶段 1 只保留身份和证据。

**阶段 1 的 F11** 要求可创建 L0 候选，并有覆盖签发方、候选摘要、基础版本、操作、期限和一次性消费的票据校验框架。缺票、过期、错版本或自报批准均保持正式版本不变。可信签发端缺席时，测试票也不能打开正式写入。既有 active 工具入口、默认状态和面板入口都须验证拒写；完成这些验证才能宣告阶段 1 F11 通过。正式生效及全系统 F11 另行验收。

## 3　decision.v1

`phase1DecisionSchemas[questionId].input/output` 为闭合 JSON Schema。公共请求字段为 questionId、taskRef、stepRef、policyVersion，输出均含 questionId、status、value、reason、source、policyVersion、elapsedMs、confidence。非 ok 分支 value 为 null，所有分支 confidence 为 null。选择输出须属于本次输入集合；parameterDigests 的键集合须恰好等于 admittedIds。两项跨字段检查由适配器执行。

| questionId | 专有输入 | ok 输出 |
|---|---|---|
| next_action | admittedIds、parameterDigests、subgoal、repairRefs、ruleVersion | 候选 ID |
| result_in_bounds | criterionId、expected、observed、verifierStatus | boolean，本地验收决定执行是否越界 |
| task_risk_level | effect、feedback、scopeRef | low、medium 或 high；保留宿主风险下限 |
| needs_human_review | actionRef、risk、policyRequiresReview、evidenceRefs | boolean，与宿主人工要求取逻辑或 |

noul 的 choice 采用最高分 ≥0.70 且领先 ≥0.15，单候选免分差；boolean 的肯定命题 ≥0.70 为 true、≤0.30 为 false、中间拒答。上述数值为版本化的初始决策策略。`low_confidence` 在 v1 无触发分支；将来启用须引入带校准依据的新字段及新契约版本。

单问初始预算 400 ms（2026-11-30 由 300 ms 上调：实测真实 Jev 单批往返 376–617 ms，300 ms 必然超时；三处硬编码收拢为 `SINGLE_DECISION_BUDGET_MS`），步骤共享 1 秒并受任务剩余时间约束；从适配器收到请求计到解析完成、拒答或终止，计入排队，无隐式重试。P95 扣除实际工具执行区间，保留拒答和超时样本。仅 next_action 遇服务不可用或超时且唯一只读候选已准入、配方和规则版本精确绑定时允许规则降级；多候选、协议异常、主动拒选均冻结。结果问题可用同命题的本地验收降级；风险或审批未知且可能写入转人工；只读动作仍需原准入。取消或预算耗尽终止派发。

### 宿主接入范围

宿主配置 `decision.enabled: true` 为原生模板和动态配方的普通调度步骤启用四类判定。`decision.endpoint`、`decision.model` 和 `decision.apiKey` 分别可由 `DSH_JEV_ENDPOINT`、`DSH_JEV_MODEL` 和 `DSH_JEV_API_KEY` 提供。`decision.riskFloor` 指定宿主风险下限，`decision.policyRequiresReview` 指定宿主人工复核要求。修复候选的派发、检查点回滚和取证探针走各自已有的原生控制器；恢复到普通步骤后再按该配置判定。

## 4　异常包出站边界

`phase1ExceptionSchema` 是实际序列化前使用的闭合 schema。六项均必需，所有层级拒绝额外键。

| 字段 | 类型及约束 |
|---|---|
| caseRef | 本案不透明标识，本地映射任务与步骤 |
| trigger | 第 1 节四类枚举之一 |
| step | `{goalSummary, actionKind, phase}`，phase 为 unexecuted 或 executed |
| observed | `{status, code, summary}`，事实来自选定本地字段 |
| expected | `{criterionRef, summary}`，未知时两值同时为 null |
| evidence | 至多 8 个 `{ref, fact}`，逐项绑定本次分析的允许引用 |

标识 1–128 字符，事实及摘要 1–256 个 Unicode 字符，完整 JSON 以实际 UTF-8 字节计最多 8192。投影时先去可省证据，再缩短摘要；必要事实无法保留则冻结。跨案引用、原始工具输入输出、对话、凭据、完整路径及票据不得进入 transport。字段 schema 只校验结构，调用点还须校验字节数、来源和引用绑定。

本地事件沿用裁决明细的 **9 个必需字段**：schemaVersion、eventId、taskId、stepRef、trigger、createdAt、ruleVersions、observation、evidenceRefs；attemptId、candidateRef、decisionRef、verifierRef、expectedRange、recentTraceRefs、checkpointRef 可选。metaCheckId、analysisId、repairRef 用后继事件关联。出站使用 caseRef 反查本地链路。

## 阶段 1 首个集成验收

从原生只读模板造一个可独立验收的执行错误。冻结后分别注入无证据、框架依赖、需人工及三项全否的判断；前三者分析提交次数应为零，最后一类在模式未命中时只提交一次。再用同一 case 重启重放、同版本模式命中、正常三步和未知副作用作对照，分别验证配额、零分析、零分析和进入对账。用捕获的模型请求校验六字段、8 KiB、证据归属与敏感哨兵；用真实验收器验证工具结果。契约层样例只验证接口，运行时集成以这些观测为准。
