# dsh-execution-runtime

本包提供 DSH 任务调度器、SQLite 运行库和 Cordis 宿主入口。合成包可装载它；源码包自身标为 `private`，要求 Node.js ≥22.23.0。默认合成配置启用运行时、允许动态任务分析，并以空原生任务列表启动。`no-tasks` 只影响按引用启动原生任务。宿主装配或 schema 校验器不可用时，应查看 `load-failed` 和具体错误。[宿主装配](src/host-plugin.js) · [启用测试](test/host-enablement.test.js)

## 主线构建一致性

宿主将 `mainlineBuildRoot` 设为可信开发仓库的绝对路径后，可运行 `runtime_run({taskRef: 'mainline-build'})`。每次调用返回一个新的 `taskId`，用 `runtime_status({taskId})` 可回查各阶段退出码。初检通过记录为 `already_current`。只有受管产物缺失或内容过期才进入修复；宿主重建后重新校验，成功记录为 `repair_verified`。多余文件、依赖损坏等故障需单独处理。修复进程中断且写入结果未知时，宿主保留仓库锁，运行进入 `reconciling`。

在线宿主会监听已配置仓库的合成包成员源码。一次保存引起的连续事件合并后，宿主自行运行主线任务；构建输出目录和清单排除项不触发任务。`runtime_status({}).mainlineSourceWatch` 展示本次挂载的监听状态，以及同一数据库中该仓库最近创建的自动运行。宿主重启后会从 SQLite 恢复这条记录，批次和失败计数则从本次挂载重新累计。按 `taskId` 回查持久记录，`trigger` 为 `source_change`、`runtime_run` 或旧记录的 `unknown`。需要保留手动运行时，可在宿主配置中设置 `mainlineSourceWatch: false`。监听只覆盖宿主在线期间。

通过 `runtime_status({}).mainlineBuildLearning` 查看当前仓库和实现版本的历史样本。目标摘要取自预期构建清单，覆盖受管产物应有的内容。同一目标上的重复修复只贡献一个快照，升级前缺少摘要的修复仅供历史回查。不同快照的计数可用于提名复核，任务彼此独立的程度仍需额外证据。

已批准模式命中时，宿主把初检目标摘要传给构建器。构建器使用即将写入的同一批预期字节核对摘要，目标已变化时拒绝写入。普通修复、提名和实际采用已批准模式分别记录。

## 执行与验收

| 入口 | 输入、权限与结果 |
|---|---|
| `runtime_run` | 传入 `taskRef`。目标、配方、工作区、工具许可和可选验收合同来自宿主注册的原生任务。 |
| `runtime_execute` | 调用方提供目标、输入、配方规格和预期结果。支持单步、多步 `steps[]` 及 `next[]` 分支。挂载实例决定工作区、范围、可见工具和可信副作用声明。 |
| `runtime_verifiers` | 列出验收原语 `exact_bytes`、`line_set`、`structure`、`sorted_lines`、`json_fields` 和分支条件 `file_exists`、`file_sha256`、`step_less_than`、`always`。 |
| `runtime_status` | 查看已注册任务及运行状态、原因、预算和配方绑定覆盖情况。数据库标识来自 SQLite 主库路径的哈希，同一标识不足以识别被替换的数据库文件。 |
| `runtime_recovery_diagnosis` | 只读比较持久化原生绑定与当前注册；匹配只涉及可比较的字段，手写配方的完整身份未知。查询不授权恢复。 |

调度器检查范围、模板版本、宿主与配方的工具许可、必需前置条件、参数 schema 和副作用声明。只有 `read` 和 `reversible_write` 可进入派发；不可逆或未知效应在执行前被拒。规则模式需要唯一的准入候选。已选动作在派发前再次准入，工具随后走调用 Agent 的公开宿主管线。没有计划或选择有歧义可进入 `waiting_analysis`，检查条件不可用可进入 `waiting_human`；已派发且结果未知的动作冻结在 `reconciling`。[准入](src/admission.js) · [调度器测试](test/scheduler.test.js)

`runtime_write_json` 和 `runtime_write_text` 在挂载工作区内独占新建文件，通过临时文件和硬链接发布完整内容，遇到已有目标、`createOnly:false` 或不支持硬链接时拒绝。`repair.replaceTool: true` 可额外注册按目标哈希核对的 `runtime_replace_json`，使用它仍需任务和配方同时授权。路径检查的保证以协作式文件系统为前提。[写入工具](src/write-tools.js)

读运行结果时应区分两个字段。

- `status: completed` 表示已通过该配方登记的验证器。动态配方的验收原语和参数由调用方选择；检查目标是否被充分表达仍需核对判据。`sorted_lines` 可核对输入与输出的重复行计数，`json_fields` 按指定字段比较值。
- 原生任务可另外配置 `acceptanceContract`。受支持的 v1 合同在派发前绑定原生引用、合同与授权；运行后重读工作区文件，单独报告 SHA-256 谓词结果。`status: completed` 和 `acceptance.status: fail` 可以同时出现；文件缺失可返回 `unknown`。该结果不证明整体目标、原则归因或治理资格。[宿主验收用例](test/acceptance-host-guard.test.js)

### 蒸馏验收

提交 `runtime_execute` 时，可将 `memory_write` 返回的 `distillation` 对象原样放入 `inputs.distillationUse`。宿主配置 `distillationGoals` 以任务 ID 为键。每项包含 `candidate` 和 `contract`。契约为 `{schemaVersion: 1, predicate: {id: 'file_sha256', version: 1}, output: {path, sha256}}`，其中 `path` 是相对于挂载工作区的产物路径，`sha256` 是宿主根据目标独立确定的预期产物摘要。运行时在建任务时记录契约。结算时要求配方宣布任务完成且独立验收通过，才写入 `completed`。验收分歧或宣布完成时缺少有效产物证据，会写入 `waiting_human`。`independentAcceptance` 返回与结算一同记录的独立判定，配方判定也一并保留。产物留在工作区供复核。目标未预登记的任务沿用配方验收，且无法用于发布或暂停经验。

两套验收都通过且任务已完成时，才可提供发布验收证据。两套验收分歧时报告 `false_accept` 或 `false_reject`。两套验收均失败时进入复核。可信宿主服务 `executionDistillationAttribution.review(identity)` 若能归因，返回原 `identity` 并补充 `status: 'confirmed'`、`claimRef` 和 `evidenceRef`。`identity` 含任务 ID、尝试 ID、候选、素材版本及蒸馏产物摘要。宿主负责验证经验实际使用、适用条件及具体主张的归因证据。 [证据实现](src/distillation-verifier.js) · [蒸馏治理工作流](../dsh-memory-manager/README.md#蒸馏治理试点)

产物内容会随任务变化时，宿主可登记 v2 契约 `{schemaVersion: 2, predicate: {id, version: 1, spec}, output: {path}}`。例如 `structure` 可用 `{rule: {type: 'array', minItems: 2}}` 约束报告结构。v2 `sorted_lines` 检查产物行序。单次有界读取提供证据摘要和属性计算所需的字节。原生 `runtime_run` 的 `acceptance` 提供读时复核。 [属性判据](src/acceptance-predicates.js)

排序并保留每条输入的任务使用 `sorted_line_permutation`。宿主预先登记 `spec: {inputPath, inputSha256, expectAscending?}`，其中路径相对于工作区，摘要绑定原始输入字节，排序默认升序。判据按 UTF-8 逻辑行比较，接受 LF 与 CRLF 换行，保留空行和重复次数。动态结算要求任务输入路径与登记一致，且该次尝试的输入和产物证据可共同回读。路径、摘要或可读性无法核实时视为未知。配方宣称完成而关系验收失败或未知时，任务进入 `waiting_human`。 [双文件证据读取](src/artifact-evidence-reader.js)

新蒸馏版本发布时，宿主还须在任务执行前登记 `distillationExplorations`。每个计划关联已登记的任务、发现或验证阶段及预测。运行时在每项任务的创建事件中固定整份计划和独立验收契约的联合摘要。发布时逐案核对同一版本的已结算尝试、独立判定及文件证据。输入相同的案例须采用同一独立判据，验证组须使用发现组之外的输入字节。实际经验采纳、输入来源及因果归因仍有各自的证据要求。 [蒸馏治理工作流](../dsh-memory-manager/README.md#蒸馏治理试点)

## 预算、持久化与恢复

数据库使用 `stateDir`，未指定时使用 `DSH_HOME/execution-runtime`，再回退到工作目录的 `.execution-runtime`，文件名为 `runtime.sqlite`。动作、工具调用、逻辑 I/O、判别和分析分别计量。验证器声明的 I/O 在业务派发前预留；超出预算会停止。逻辑读取量和模型调用次数不能换算为系统调用数或 token 消耗。[存储实现](src/store.js)

租约和递增的 `fence` 用于拒绝失权写者后续的预留和结算。`recoverRun` 冻结未结尝试，保留已用预算。旧 worker 的在途副作用仍可能稍后发生，调用方声明的 `evidenceRef` 不足以自动对账或重放。底层有暂停、环境比对、恢复预留、检查点和补偿逻辑；绑定了原生验收合同的任务拒绝恢复、修复和对账，绑定了生成配方的任务也拒绝恢复、修复。工具入口只提供恢复诊断。[迟到副作用测试](test/late-effect-recovery.test.js) · [配方绑定测试](test/recipe-run-binding.test.js)

## 桥接复核

冻结异常的元评估完成三问后，读取 `task.inputs.bridge` 中的策略输入。按以下优先级记录单一触发原因。

1. `manual` 由 `task.inputs.force_bridge_check: true` 或 `task.inputs.bridge.force_bridge_check: true` 触发。
2. `high_risk` 用于存在桥接提案且宿主判定需人工复核、候选副作用为 `irreversible`，或输入或提案声明 `irreversible: true`、`external_side_effect: true`、`target_layer: 'L0' | 'L1'` 的情形。
3. `history_failure` 按 SQLite 中同一工作区、相同 `scopeRef`、相同有向端点的其他异常案例计数。每个有 `blocked` 或 `construct_first` 实测记录的案例计一次。
4. `first_bridge` 表示 `existing_bridges` 中缺少相同有向端点，或提案端点不完整。
5. 其他情况记录 `skipped` 并跳过策略计算。

宿主可在 `analysis.bridgePolicy` 设置 `historyFailureThreshold`（默认 1）、`policyVersion`、`maxDepth`、`maxPathNodes`、`dualityBridgeType`。原生宿主还可传入 `isHighRisk({run,attempt,proposal,check})` 追加高风险条件，或将 `pathPosition` 传给策略以判定节点位置。自定义策略应配置独立的版本标识。

元检查在同一事务中记录原三问 `answers`、原路线 `route`、实际 `action`、完整 `bridge_check_result` 和精简 `bridge_check`。`blocked`、`construct_first` 或 `causal_type_misjudged: true` 会使协调器进入 `waiting_human`。`construct_first` 的回执在 `analysis.bridgeExploration` 提供案件、检查标识和因果结构对应的对照问题，用 `clis_bridge_explore` 核对中间维度假设。SQLite 提交后，宿主如有 `valves.recordBridgeCheck`，会将精简裁决和案例标识发送给它；此副本采用尽力投递，历史查询直接读取 SQLite。

## 异常分析与原生修复

宿主可使用显式配置的 HTTP 分析器，或使用可用的宿主 LLM。动态任务还要求 `analysis.allowDynamic: true`；调用方的任务参数不能启用它。异常包可能包含目标、工作区路径、参数、结果和证据引用，传给所配置的服务时无脱敏保证。分析受任务截止时间、分析预算和传输超时约束，迟到的结果不会取得派发权。[分析装配](src/host-plugin.js) · [动态任务分析测试](test/dynamic-analysis-host.test.js)

动态任务只记录提议。原生 `runtime_run` 的自动修复入口要求模板启用 `autoRepair`、任务处于 `waiting_analysis`、分析路线为 `repair_directly`，并有持久、未消费、无需人工复核的 `retry_with`。候选须匹配原配方版本和许可工具，重新准入后由原验证器核对。JSON 修复策略另查产物所有权与预期哈希。底层调度器还处理受信探针取证、放弃和有检查点的回滚；原生工具的自动分支只选择符合上述条件的重试。未知结果保持冻结。[原生派发条件](src/plugin.js) · [原生修复测试](test/native-repair-entry.test.js) · [修复策略](recipes/json-repair.js)

`tools/post-execute` 可在重复且相关的失败后附加可选提示，默认阈值为两次。提示只提供入口；是否采用、后续目标是否达成需另查。[介入策略测试](test/intervention.test.js)

## 跨任务修复模式与阀门

解析器将 `listPatternEvidence()` 按签名返回的 `repairs[]` 展平后交给汇总器。汇总器按 `repairId` 去重，用已结算且明确成败的修复计算成功率，按不同 `taskId` 计算覆盖数。达到门槛后，仍需匹配当前上下文和已批准的模式正文。集成测试以五条已结算修复记录验证第六个同类任务可命中模式。 [数据库输出](src/store.js) · [解析器](src/pattern-resolver.js) · [跨任务测试](test/pattern-cross-task-e2e.test.js)

`runtime_pattern` 用 `patternId` 选择宿主登记的正文，并检查批准状态、到期时间和正文版本。`human:true` 是调用声明；显式委托策略也可在满足条件时签发标记为 `automation:` 的批准。启用 `valves.enabled` 后，宿主优先使用传入的 `confirmRule`，缺省时可调用已挂载的 `valves.confirm`。后者自行签写入许可；桥未传 `human` 或 `permit` 不能证明有真人在场。要求真人批准的部署由宿主写入端核实该条件。[批准条件](src/pattern-approval.js) · [阀门桥](src/valve-bridge.js) · [宿主写入端选择](src/host-plugin.js)

独立的修复事件投递路径已经接入。修复结算时在 SQLite 事务中保存 `repair_finished` 及待投递记录；宿主派发器向 valves 接收器投递，按回执标记，未确认可重试。接收、双端记录一致、复读当前文件字节和持久技术审查分别回答不同问题。它们不会自动确认规则，也不提供目标或原则归因证明。[投递器](src/outbox-dispatcher.js) · [宿主证据集成测试](test/host-evidence-service.test.js)

## 历史配方与知识接口

`runtime_recipes` 返回历史规格。`identity_unverifiable` 表示无法核验身份，`identity_verified_requires_admission` 表示身份匹配且重新使用仍需当前授权和验证。历史计数混合所有来源，可能丢失或重复；`verifiedRuns` 仅计通过所选验证器的完成。新记录只把 `failed` 和 `cancelled` 计为失败，历史失败计数可能含其他状态。排序用于检索，无法独立证明生产成效。损坏的规格返回 `recipe_library_corrupt`。[配方库](src/recipe-library.js)

`runtime_status` 的 `recipeOutcome.coverage` 区分 `bound`、`unbound`、`unavailable`。`runtime_recipes(bindingLimit)` 可另查 1–100 行绑定汇总；加 `bindingCursor: ""` 从第一页开始，后续传 `nextCursor`。分页固定 rowid 高水位，状态逐页取快照；游标由调用方控制，部分不可读的数据保留为未知。成员稳定性依赖正常隐式插入、无替换或删除、无 VACUUM 或数据库替换。历史未绑定任务不回填。`origin` 取自声明。[绑定读写实现](src/store.js)

`runtime_knowledge` 要求 `domain`（`formal`、`workspace`、`scratch`）、对象 ID 和版本。默认适配器关闭。内置 SAG 适配器无法验证域、对象与版本；配置有效凭据后，读和带路径的写均在发起检索或索引前以 `knowledge_identity_unsupported` 拒绝。无密钥的读、缺路径的写各有自己的错误。抽象接口支持可信适配器分别报告存储与索引状态；已注册目录的正文检索由记忆插件的 `memory_sag` 提供。[SAG 适配器](src/knowledge-sag.js) · [知识接口测试](test/knowledge-wiring.test.js)

## 验证

在本包目录运行 `npm test`。宿主集成用例需能解析已安装的 DSH 模块，可用 `DSH_SEAM_HOST_ROOT` 指定安装根；涉及 valves 的集成测试也可设置 `DSH_INSTALL_DIR`。变异测试和外部探针的命令见[包脚本](package.json)。真实 Jev 探针另需 endpoint、model 和 API key，缺少配置时报告 `external_dependency_not_verified`。
