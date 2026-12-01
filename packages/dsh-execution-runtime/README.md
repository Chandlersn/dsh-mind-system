# dsh-execution-runtime · 执行任务并验收文件

交付一份排好序的名单时，只看首尾两行，很容易漏掉中间少了一条重复记录。执行运行时可以读取输入和产物，按约定检查行序和每一行的出现次数。任务 ID 将工具调用、验收结果和运行状态关联起来，接手的人可以据此复核。它也适合检查 JSON 的必需字段、输出的精确字节，或运行团队预先登记的任务模板。

## 安装和工作区

按[根目录安装指南](../../README.md)安装合成包，使用 Node.js ≥22.23.0。本源码包标为 `private`，由合成包装载。合成包中 `execution-runtime` 配置为 `enabled: true`、`tasks: []`、`analysis.allowDynamic: true`。在目标配置档打开新会话，请 agent 调用 `runtime_verifiers({})`，应能看到 `sorted_lines`。`runtime_status({})` 列出的原生任务可以为空，此时仍可通过 `runtime_execute` 提交文件任务。[装载配置](../dsh-mind-system/cordis.patch.yml) · [包版本要求](package.json)

`workspaceRoot` 指定运行时可操作的目录，默认取 DSH **宿主进程的工作目录**，可能与聊天会话的工作目录不同。可以在合成包 `id: execution-runtime` 下配置工作区，填入已存在的绝对路径。以下示例还关闭动态任务的异常分析。合成包默认允许此分析使用调用者的宿主模型；任务目标、路径、工具参数、结果和证据引用可能发送给模型服务，无法保证脱敏。[宿主配置与模型选择](src/host-plugin.js)

```yaml
config:
  enabled: true
  workspaceRoot: /absolute/path/to/workspace
  tasks: []
  analysis:
    allowDynamic: false
```

## 试一次能发现漏行的验收

在 DSH 会话中，依次让 agent 调用以下工具。使用两个尚不存在的文件名；再次演示时请同时更换输入和输出名。本例提供已知的三行结果，验证器负责独立读取两份文件并比较。

1. 调用 `runtime_write_text` 准备输入。

   ```json
   {"path":"sort-demo-input.txt","content":"pear\napple\napple\n"}
   ```

2. 调用 `runtime_execute` 提交目标、允许的写入工具和验收条件。

   ```json
   {
     "goal": "Sort the list in ascending order and preserve duplicate lines.",
     "origin": "verification",
     "inputs": {"inputFile": "sort-demo-input.txt", "outputFile": "sort-demo-output.txt"},
     "recipe": {
       "recipeId": "sort-demo-with-duplicates",
       "tool": "runtime_write_text",
       "effect": "reversible_write",
       "arguments": {"path": "{{workspaceRoot}}/{{outputFile}}", "content": "apple\napple\npear\n", "createOnly": true},
       "verifier": {"primitive": "sorted_lines", "parameters": {"expectAscending": true}}
     }
   }
   ```

3. 核对返回的 `status` 为 `completed`，并按返回的 `taskId` 调用 `runtime_status` 查运行状态和预算。打开输出文件，应有两行 `apple` 和一行 `pear`。要检验失败路径，用新的 `recipeId` 和 `outputFile` 再运行，将输出内容改成 `apple\npear\n`；虽然仍是升序，重复数不符，验收应无法通过。[判据实现](src/verifier-primitives.js)

## 怎样选择入口和判据

| 需要做的事 | 工具与可核对的结果 |
|---|---|
| 为本次任务指定输入、动作和验收 | `runtime_execute` 支持单步、多步及条件分支。调用方选择判据及参数；宿主决定工作区、工具许可和可信副作用类型。 |
| 让多人执行同一个预定任务 | 由宿主先登记模板，再调用 `runtime_run` 并传 `taskRef`。若模板配置了 `acceptanceContract`，检查返回的 `acceptance`；配方完成和独立合同失败可能同时出现。 |
| 选择验收方式 | `runtime_verifiers` 列出 `exact_bytes`（已知 SHA-256）、`line_set`（忽略顺序和重复）、`structure`（JSON 形状）、`sorted_lines`（排序且保留重复）、`json_fields`（指定字段值），以及可用的分支条件。 |
| 新建示例或产物 | `runtime_write_text`、`runtime_write_json` 在挂载工作区独占新建目标。文件已存在或文件系统不支持所需硬链接时会拒绝。宿主可显式启用 `repair.replaceTool` 注册哈希受控的 `runtime_replace_json`，任务仍需另获授权。 |
| 找回一次运行或配方 | `runtime_status` 按 ID 查运行。`runtime_recipes` 按目标查配方及所选判据的完成计数。复用时须通过本次准入；样本混合了不同来源。 |
| 排查一次中断 | `runtime_recovery_diagnosis` 只读比较已存的原生任务绑定与当前宿主注册。已派发动作的结果未知时进入 `reconciling`；应先检查实际文件和记录，再判断后续操作。 |

状态库为 `stateDir` 下的 `runtime.sqlite`。未指定时使用 `DSH_HOME/execution-runtime`，缺少 `DSH_HOME` 时使用宿主工作目录下的 `.execution-runtime`。预算分别计量动作、工具调用、逻辑 I/O 与分析。`waiting_analysis` 或 `waiting_human` 时查看具体 `reason`。`completed` 表明所选判据通过，只有判据覆盖的属性得到验证。[调度器](src/scheduler.js) · [持久化实现](src/store.js)

## 可选集成与使用边界

| 使用场景 | 启用条件与可见行为 |
|---|---|
| 用模型解释异常 | 合成包允许动态异常分析，优先使用显式配置的 HTTP 分析器，否则使用可用的 DSH `llm` 服务。没有可用分析器时仍可执行确定性验收。动态任务记录提议；原生模板需配置 `autoRepair`、具备合格重试提案并重新通过准入，才会重试。另设的 `decision.enabled` 可连接 Jev 决策服务，合成包未启用。[宿主装配](src/host-plugin.js) |
| 将修复模式交给规则治理 | `runtime_pattern` 需要宿主登记的模式、版本匹配且未过期的批准，以及显式启用的 `valves.enabled` 写入端。默认合成配置未开启此写入。宿主须核实批准来源。修复事件另经持久投递队列发送给可用的 valves 接收器，可用事件 ID 核对双方记录和产物。[阀门手册](../dsh-valves/README.md) |
| 核对经验是否支持目标 | 在任务执行前配置 `distillationGoals`，运行结果的 `independentAcceptance` 单列宿主判据。发布受治理经验还要登记 `distillationExplorations`，逐案核对发现组与验证组。两套结果分歧时需复核；需要因果归因时另取可信宿主证据。[目标与证据核对](src/distillation-verifier.js) |
| 使用知识库 | `runtime_knowledge` 要求知识域、对象 ID 和版本。默认未启用 `knowledge.enabled`。内置 SAG 适配器即使取得凭据，仍无法证明这三项身份，读取或带路径的写入会返回 `knowledge_identity_unsupported`。如需搜索已索引正文，使用记忆插件的 `memory_sag`。[适配器](src/knowledge-sag.js) · [记忆插件](../dsh-memory-manager/README.md) |

### 验收技能中的行处理程序

在宿主 `execution-runtime` 配置中预先登记输入和预期输出的 SHA-256。此例预期输出为 `a`、换行、`b`，末尾无换行。`skillRoot` 默认为 `DSH_HOME/skills`，自定义时填宿主拥有的绝对路径。

```yaml
skillTasks:
  - taskRef: check-lines
    name: normalize-lines
    input: " b \na"
    expectedOutputSha256: 7e18f737311b2dc3b2f269dd78396b0351f14fb66efa879f768cb23181883c78
```

在 `normalize-lines/SKILL.md` 中放一个以下形式的代码块。解释器按顺序执行 `trim-lines`、`sort-lines`、`unique-lines` 中的 1 至 16 个操作，接收至多 64 KiB 的 UTF-8 文本，输出以 LF 连接各行。技能目录里的脚本作为原始字节参与快照。

````markdown
```dsh-skill-v1
["trim-lines", "sort-lines"]
```
````

调用 `runtime_run({"taskRef":"check-lines"})`。每次执行先读取整个 bundle 并固定版本，再处理宿主登记的输入，返回实际 `output`、`attemptId` 和摘要验收结果。若只允许一个版本，在该任务配置中增加 `version`。宿主服务 `executionSkillEvidence.snapshot({name})` 提供版本和完整文件清单，`listTasks({name,version})` 列出匹配任务，`inspectTask({taskRef,version,attemptId})` 供 memory 回读同次结果。省略 `attemptId` 时选取该注册与版本的最近一次结果。变更宿主输入或预期输出将使先前注册的结果不再适用于当前注册。

快照上限为 256 个目录及文件节点、12 层目录、每文件 1 MiB、合计 4 MiB。符号链接、硬链接文件、特殊文件和空目录均使快照不可用。版本摘要覆盖所有相对文件路径、长度和文件摘要。宿主注册、运行时 SQLite 库和技能根目录的操作系统所有权构成信任边界。`procedureConsumed` 仅说明该确定性解释器实际执行过所记录版本的行处理操作，模型是否遵循正文和原则归因保持未知。[程序与查询契约](src/skill-tasks.js) · [宿主入口测试](test/skill-task-host.test.js)

### 维护本仓库的自动构建

若要让宿主检查这个仓库生成的合成包，把 `mainlineBuildRoot` 设置为可信源码副本的绝对路径。随后可调用 `runtime_run({"taskRef":"mainline-build"})`。用返回的 `taskId` 查各阶段结果：`already_current` 表示初检通过，`repair_verified` 表示受管产物过期或缺失，重建后复验通过。多余文件、损坏的依赖等故障需单独处理。[构建任务](src/mainline-build.js)

提供该目录后，在线宿主默认监听受管成员源码。设置 `mainlineSourceWatch: false` 可保留手动执行。`runtime_status({}).mainlineSourceWatch` 显示监听状态和最近的自动运行；`mainlineBuildLearning` 按实现版本与不同目标快照汇总，同一目标的重复修复只贡献一个快照。达到提名门槛只产生待审候选。[源码监听](src/mainline-source-watch.js) · [构建证据](src/mainline-build-evidence.js)

## 源码副本验证

在仓库根运行 `node --test packages/dsh-execution-runtime/test/verifier-primitives.test.js`，应看到排序验收同时接受正确顺序、拒绝缺行或顺序错误的结果，测试汇总中 `fail` 为 0。这条命令在临时目录复核判据；要核对目标配置档的实际装载和权限，使用前面的会话示例。[验收测试](test/verifier-primitives.test.js)
