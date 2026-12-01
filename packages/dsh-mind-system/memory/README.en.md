# DSH Memory Manager

[简体中文](README.md) · English

When someone takes over an offline deployment, they may find the command that pinned a dependency without knowing which requirement justified the pin or which sample passed acceptance. Memory Manager keeps those decisions in local Markdown files organized by area of work. In a later DeepSeek Harness (DSH) session, the agent can follow an index entry to the original evidence and check whether the conditions still apply. Projects that use the same memory root share these entries. Include the project name and scope in project-specific decisions.

## Install and check the active profile

1. Follow the [repository installation guide](https://github.com/Chandlersn/dsh-mind-system/blob/main/README.en.md#install-from-source) to prepare DSH, build the combined bundle and install it in the profile you use. The bundle includes Memory Manager. Enable one copy per profile.
2. To customize storage, find `id: memory-manager` in the [bundle configuration](https://github.com/Chandlersn/dsh-mind-system/blob/main/packages/dsh-mind-system/cordis.patch.yml). `memoryRoot` defaults to `memory/` under the DSH home directory. `skillRoot` selects the separate host skill directory. Set `collideRoot` to your own notes directory if you use the experimental notes panel.
3. Open a session in that profile and ask the agent to call `memory_read` with `{"kind":"index"}`. Check that `path` points to `MEMORY.md` in the expected root. An existing index returns its text in `content`. A fresh root without an index returns `found: false`. If the agent cannot find the tool, check plugin activation in that profile and any restart instruction from the host.

## Three workflows

**Recover the basis for a decision.** To find out why an offline deployment pinned a dependency last month, ask the agent to call `memory_search` with `{"q":"offline deployment","after":"2026-04-01","before":"2026-04-30"}`, substituting the relevant dates. Hits include file, line, excerpt and attributed date. For a hit in `functions/offline-deploy.md`, call `memory_read` with `{"kind":"function","name":"offline-deploy"}`. Cite the constraints and verification from that entry. The search date can fall back to a file modification time, so check the text for the date of the decision itself.

**Leave a handoff another session can use.** Record the conditions, decision and observed result in the day's note. Once the topic recurs, read relevant entries from at least three distinct days. They can be weeks apart. Call `memory_write` with `feature`, `title`, `summary`, `sources` and `sourceReason`. Use `verification` for the acceptance evidence and `currentState` for the current practice. Inspect `selfCheck` in the receipt and read the area back by name. Once the topic is stable, call `memory_index` with `zone: "functions"`, its `name` and a one-line `summary`. Read the index in another session and follow the row back to the source. With one or two source days, `cadenceException` requires a supported Chinese prefix (`用户显式要求：`, `当日踩坑因果：` or `安全约束：`) followed by the specific reason. A request with zero readable source days fails.

**Review stale handoff instructions.** Call `memory_check` and inspect the reported code and location. For example, `R3` identifies a stale file-head summary, `R5` an existing file missing an index entry, and `R10` a link issue. Use `memory_inbox` with `{"action":"list","statusFilter":"open"}` and open the named source. After correcting a stale summary in the default root, pass the R3 ticket's `fingerprint` to `memory_check` and inspect the recheck outcome. Other tickets need evidence appropriate to their findings. The Web memory panel also lets you browse entries and outstanding findings.

## Optional passage search with SAG-Wiki

Local `memory_search` works on the memory root. Add SAG-Wiki when you want matching passages from project manuals, design notes or other indexed directories. [Official project](https://github.com/Zleap-AI/SAG-Wiki) · [Official downloads](https://github.com/Zleap-AI/SAG-Wiki/releases/latest) · [CLI guide](https://github.com/Zleap-AI/SAG-Wiki/tree/main/npm/sag)

1. Install the CLI with `npm install -g @zleap-ai/sag`. In each directory you want to search, run `sag add`. Use `sag list --json` to check indexing progress for that directory.
2. Run `sag api key create --name "DSH"`. Provide the issued local API key to the DSH process through `SAG_API_KEY` when launching the host. On Windows the adapter can also read a single-line key from `%APPDATA%/com.sag.desktop/api-key`. Keep credentials outside the memory root. The plugin's fast search requires the local API key and works without a model key.
3. Run `sag api start` and inspect `sag api status --json`. The plugin also attempts to start the API on load. Set `SAG_BIN` if the host needs an explicit path to the CLI. The adapter reads the configured local API port and defaults to `http://127.0.0.1:24681`. [Adapter source](src/sag.js)
4. In DSH call `memory_sag` with `{"action":"status"}` and inspect `apiRunning` and the paths in `roots`. Search for a distinctive phrase from a known file with `{"query":"distinctive phrase from your document","limit":3}`. Verify the path and available lines in `hits` against the source. Use `paths` for absolute directory scopes and `exclude` for directories to omit. `hostElapsedMs` measures host time, and `elapsedMs` reports engine time when available.

For `no_key`, check whether the DSH process can read the key. For `http_401`, check that the API accepts it. For `network` or `timeout`, check the service and port. If a successful search returns zero passages, check indexed roots, indexing progress and query scope. To probe one memory file, pass both `file` and a distinctive `phrase` to `status`. A miss leaves that file's indexing status unconfirmed.

## Storage and organization

```text
memory/
├── YYYY-MM-DD.md          first-hand daily material
├── month/YYYY-MM.md       one archive per month, with entries retrievable by date
├── functions/<area>.md    current practice, evidence and dated conclusions
├── insights/<theme>.md    reusable principles, sources and boundaries
├── dao/                   formal propositions, with candidates in _candidates/
├── capabilities/          external tool invocations and prerequisites
└── MEMORY.md              index, shared constraints and environment facts
```

```text
Daily notes and archives
   ▼ read the relevant dates and summarize what holds across them
Area of work → principle supported across areas → proposition derived from several principles
   ├─ stable topic → one-line index entry → original source in a later session
   └─ repeatable procedure → candidate in the host skill directory
```

| Layer | What belongs here | Example of misplaced material |
|---|---|---|
| Index and panel (器) | A short pointer to a topic | A full deployment manual fills an index row. Move the steps into the area entry or skill. |
| Area of work (术) | How to repeat a task and under what conditions | Several entries repeat a principle. Check their evidence before extracting the common rule. |
| Principle (法) | Where a rule applies and when it fails | A supposed principle only works as a fixed command sequence. Keep it with the procedure. |
| Proposition (道) | An argument derived jointly from at least five distinct existing principles | A single technology choice supports a project decision. Keep it in the area entry. |

The function-area layout draws on [lantern's memory-function-org skill](https://github.com/Chandlersn/lantern/tree/main/skills/memory-function-org).

## Nineteen memory tools and their outputs

The memory check reports rule codes in the R0–R28 range. Each finding points to the location to inspect.

| Tools | What you can inspect |
|---|---|
| `memory_read`, `memory_search` | Index text, named entries, daily notes and ranked excerpts with source locations and date filters. |
| `memory_sag` | Passages from registered directories, root status and a probe for one file. |
| `memory_write`, `memory_index` | An updated area file and a separately published index row. Read each back to check the result. |
| `memory_insight`, `memory_dao` | A sourced principle in `insights/`, or a candidate or formal proposition. Formal proposition index entries need separate registration. |
| `memory_capability`, `memory_skill` | Recorded instructions for external tools, or a candidate procedure in the host skill store. Skills default to `skills/` under the DSH home. |
| `memory_distill_review` | `list` returns candidates, material versions and source ranges. After reading the sources, submit a `review` and look up the `receipt` for that version. |
| `memory_cycle` | `begin` opens a real task record. After the read and change, `report` lists their call IDs. `checkpoint` rereads the files and provides a review question ID bound to the artifact version. |
| `memory_usage` | Counts of reads and caller-declared positive or corrective signals in a time window. |
| `memory_check`, `memory_inbox` | Coded findings and ticket records retrievable by status or fingerprint. |
| `memory_fold` | Dated summaries of older area entries. `keep` selects how many recent blocks to retain in full. |
| `memory_federation` | With `federation.root` and `projects` configured, `sync` copies project indexes into the federation root and `check` inspects copies and links. |
| `memory_retention_inventory` | Bounded file counts, byte totals and indications of unknown or unreadable scope for selected memory and default host storage locations. |
| `memory_rename`, `memory_delete` | Rename, merge and lower-layer deletion are suspended pending safe concurrent updates. Valid requests return `safe_rename_unavailable` or `safe_delete_unavailable` before writing. |

## Distillation governance pilot

Use this per-area workflow when a conclusion needs task-level acceptance before publication. It requires the associated runtime and Valves services.

1. Use `memory_distill_review` with `list` to find the candidate and `materialVersion`. Read the cited source ranges and submit a `review` for that version.
2. Give `memory_write` every source date in the reviewed version and pass the version as `distillVersion`. Retain `candidate`, `materialVersion` and `artifactSha256` from its receipt.
3. The host must preregister task goals and a plan with discovery and validation cases. The runtime binds the artifact through `inputs.distillationUse` and records task acceptance. For initial publication, call `memory_index` with the draft's exact `summary`. Include the three receipt fields, the plan's `explorationId` and a passing `validationTaskId` in `distillEvidence`.
4. For a subsequent counterexample, submit the same candidate, version and task ID using `memory_distill_review` with `challenge`. The response reports verifier disagreement when the checks differ. If both checks fail, the files are verifiable and the host confirms attribution, the version can be suspended from index recall and automatic SAG injection. The source remains available for direct reading.

## Limitations

- Automatic user-message capture defaults off. Screen and redact material when editing a daily note directly. A readable note does not authenticate its author. Automatic monthly archiving is suspended. Existing archives remain readable.
- Recall has relevance, time and text budgets. Open the named source when you need to cite a decision. Retrievals, usage counts and review responses show what was retrieved, recorded or answered. Adoption and task outcomes require independent evidence.
- Markdown skills can be created, read and revised. For line-oriented text tasks, `memory_skill(crystallize)` accepts a `program` using `trim-lines`, `sort-lines` and `unique-lines` in execution order. Omit `unique-lines` when duplicates must be preserved.
- Register a `taskRef`, candidate `name`, test `input` and `expectedOutputSha256` in the runtime's `skillTasks` configuration. Run `runtime_run({taskRef})`, then inspect the version's results and outstanding publication requirements with `memory_skill({action:'review',name})`. Run the registered cases again after revising the program. Each verdict covers its registered input and expected output.
- Checks and inventory cover what the plugin can read. Counts marked unknown are lower bounds. Inventory omits runtime SQLite/WAL files and system caches. Teams with retention or audit requirements need separate backup and verification arrangements.

[Tool and configuration source](server.js) · [Package tests](https://github.com/Chandlersn/dsh-mind-system/tree/main/packages/dsh-memory-manager/tests) · [MIT license](LICENSE)
