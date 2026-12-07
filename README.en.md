# DSH Mind System

[简体中文](README.md)

A problem returns after the apparent fix. What did the team try last time? Did the change solve the underlying problem, or only move the symptom? And what evidence would make the next fix worth keeping?

DSH Mind System brings six components into a DeepSeek Harness profile to help an agent answer those questions across sessions. Memory can retrieve earlier decisions, CLIS and Meta Framework can help examine the problem, Execution Runtime can check a defined output, and Valves can record decisions about candidate rules. Agent Mind connects this work to the host conversation by recognizing situations and offering tool-selection guidance.

![The live architecture view](packages/dsh-mind-system/assets/shot-graph.png)

## Five things worth seeing

**1. See the architecture and its observations.** The panel shows relationships between memory, recall, checks and the inbox, alongside observed activity and results when available. Static relationships and missing or stale evidence are visible too. The screenshot captures one moment; consult the panel legend for current line styles and colors.

**2. Memory is distilled in stages, with write gates.** Daily records can inform reusable function experience and transferable insights; a dao proposition requires at least five laws and a shape check. The capability ledger and skill library record tools and procedures separately. A write that fails its applicable gate is refused with a reason.

**3. Skills have tiers and a lifecycle.** The library uses recorded usage signals and lifecycle data to display general, specialty and experimental tiers. An aging sweep can mark qualifying skills stale or archive them. Calls outside the recording path remain unknown, and a usage record alone does not establish task success.

![Skill pyramid and tier filters](packages/dsh-mind-system/assets/shot-skills.png)

**4. Surface findings and prompt review.** Health checks can send findings to the inbox. When its intervention conditions are met, CLIS can prompt a review of recurring failures. Whether a prompt was issued or adopted must be checked separately.

**5. Acceptance is checkable, not claimed.** The runtime verifies real artifacts against a chosen predicate — ordering with duplicates preserved, required JSON fields present, byte-exact output. Passing means the artifact satisfied that predicate; it does not claim the underlying problem is solved.

## How the pieces work together

Imagine a service queue that shrinks when you add workers, then grows again. You can describe that behavior in an ordinary DSH conversation. Agent Mind looks for signals in the request; the agent can retrieve earlier decisions, use CLIS to examine whether delayed feedback is plausible, and use Meta Framework to question whether queue length is the right measure. If there is a concrete output to check, a runtime task can apply a specified verifier and record the result. The result is evidence about that check, not proof that the service problem is solved.

The system can also bring relevant context forward without waiting for a named tool: host hooks support situation recognition and memory recall, and CLIS can inject diagnostic hints after qualifying failures. This depends on host integration, configuration and matching signals; hints can be missed, and the agent decides how to use them. You can inspect signals with `mind_signals` and intervention counts and misses with `clis_metrics`.

Over time, recorded decisions and outcomes can become material for reuse. Memory Manager supports reviewing and distilling source records, while the runtime can collect repair evidence and propose a rule when configured criteria are met. These are reviewable candidates, not automatic proof of improvement or authorization to apply a repair. The individual components remain available on their own.

`clis_bridge_explore` turns an experience into a reviewable candidate: it first looks for cases where the same observed source leads to different outcomes, so a new intermediate dimension is needed only when current observations cannot distinguish them. With an observer and criterion (`frame`) and a baseline, it also compares old and new rules on held-out cases, reporting baseline counterexamples, retained cases and regressions; this comparison can break a tie between candidates. It compares caller-supplied predictions with observations, not proof that the rule was adopted in a real task or improved the outcome. [Bridge review example](packages/dsh-clis/README.md)

Review records count only calls that can become evidence (memory reads, changes, cycle control and bound questions); ordinary tool traffic no longer exhausts the bounded ledger, so a long session cannot lock itself out of review. An already-overflowed session does not recover from a code update, and its old state is not cleared to fake recovery.

## Rule origins and context evidence

When provided, a rule's `source_context` records its genesis: the original problem, reference frame, creator context, explicit premises and unknown boundaries. It also records contexts in which the rule was validated or invalidated and the last context check. These are declarations to review, not authenticated history or proof that a rule works. For upward admission from L2 to L1 or L1 to L0, Valves requires a complete genesis for both positive and negative candidates, alongside the applicable evidence and review gates. Admission alone does not activate a rule. Formal insight and active dao writes also check source context and the supplied source-version hashes against current source bytes; missing or changed evidence is not silently filled in. Official dao activation is currently unavailable until an independent approval verifier is connected. Negative-rule mutations require an authorization function supplied by the host.

When an approved repair pattern is considered for reuse, the context result distinguishes **match**, **mismatch** and **unknown**. A match requires the applicable approval, scope and evidence gates as well as matching host-bound declarations for the original problem, context, reference frame and premises. An identified invalidated context calls for human review; other mismatches are downgraded or sent for human review depending on the rule layer and effect. Missing, incomplete or incomparable context remains unknown and does not suppress analysis. Matching identifiers and hashes establish consistency of declarations, not their semantic truth.

For registered native tasks, `runtime_native_context` can inspect a declaration bound to the task, attempt, run and pattern versions. For a mainline build repair decision, `runtime_mainline_context` can inspect a version- and digest-bound observation, including recorded history when available. These tools return unknown when their required binding or evidence cannot be established. Historical consistency does not authenticate the declaration, prove the task goal, or establish that a rule caused an improvement. The deployed default has no native-task or mainline context declarations; without host configuration these observations remain unknown. No live outcome is implied by the availability of these paths.

## What you can do with it

- **Recover a decision and its constraints.** If a team chose a storage engine for an offline deployment, Memory Manager can find the original entry by topic or date. Open it to see which requirements drove the choice. Optional SAG-Wiki integration extends passage search to indexed project directories.
- **Choose what to measure after a fix wears off.** Suppose increasing concurrency briefly shortens a queue before it grows again. Agent Mind can surface a diagnostic prompt, and CLIS can use the observed timing to distinguish a one-way effect from a feedback loop. Meta Framework can help reframe the question around end-to-end wait time when queue length alone leaves the user impact unclear.
- **Make an acceptance criterion reproducible.** A sorted contact list may legitimately contain duplicate lines. The runtime’s `sorted_lines` verifier checks both ordering and the number of occurrences of each line in the output file. The task ID gives the next person a way to inspect the run and its recorded result.
- **Review a repair before reusing it.** For configured automatic builds, `runtime_status` reports outcomes across distinct target snapshots for the same implementation version and provides the latest task ID for inspection. A threshold can produce a candidate for review; distinct snapshots do not establish independent tasks, and a candidate is not an effective rule or proof of success. Valves records admission decisions and their reasons.

For line trimming, sorting and deduplication, the host can test a candidate's declarative program against inputs and expected outputs registered in advance. Once every registered case passes for that version and its distilled sources are approved for reuse, the skill panel can publish a version-specific name. Suspending a source stops delivery of that publication. [Task configuration](packages/dsh-execution-runtime/README.md)

## Install from source

Use Node.js 22.23.0 or newer and a working [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) installation. The commands below target the `web` profile. Substitute the name of the profile you actually launch.

```sh
git clone --config core.autocrlf=false https://github.com/Chandlersn/dsh-mind-system.git
cd dsh-mind-system
npm install --prefix ./packages/dsh-mind-system/meta --workspaces=false --ignore-scripts --no-package-lock
npm run build
npm run verify-combined
dsh plugin --profile web add ./packages/dsh-mind-system
```

The npm command installs the reframing engine where the bundle loads it. Continue when `verify-combined` reports `ALL PASS`. DSH links the local package directory, so keep the checkout at that path. Enable the combined bundle once per profile to avoid duplicate registrations from standalone copies of its members.

Review the [bundle configuration](packages/dsh-mind-system/cordis.patch.yml) for your deployment. Set `memory-manager.collideRoot` to your own notes directory if you use that feature. The bundle enables `execution-runtime.analysis.allowDynamic`, which allows task details, paths, arguments and outcomes to reach the configured model provider during failure analysis. Set it to `false` in the runtime configuration if that data must stay local.

## Verify in DSH

Open a session in the target profile and ask the agent to **call `mind_signals` and `runtime_verifiers`**. The first result should list signal names and trigger words. The second should include acceptance checks such as `exact_bytes` and `json_fields`. If either tool is missing, check the bundle’s activation state in Plugin Manager and restart the target host if required. These calls check live registration after the source check above.

## Use the tools

Start with the work you need done, such as “This queue keeps growing after we add workers; find our previous decision and help me investigate what to measure.” The agent can combine recall and diagnosis in the same conversation. To inspect a particular step, ask for a tool directly; these examples are useful starting points:

| Component | Example request in a DSH conversation |
| --- | --- |
| [Agent Mind](packages/dsh-agent-mind/) | “Use `mind_signals` to show which signal matched my last request.” |
| [CLIS](packages/dsh-clis/) | “Adding workers briefly reduces the queue, then it grows again. Use `clis_classify` to identify plausible causes and tell me what observation would distinguish them.” |
| [Meta Framework](packages/dsh-meta-framework/) | “Use `meta_reframe` to reconsider our question about queue length. Which assumptions would change the diagnosis?” |
| [Memory Manager](packages/dsh-memory-manager/README.en.md) | “Use `memory_search` to find our previous queue-sizing decision, then read the original entry and quote its rationale.” |
| [Valves](packages/dsh-valves/) | “Use `valve_metrics` to report how many candidates were evaluated and why some were skipped.” |
| [Execution Runtime](packages/dsh-execution-runtime/) | “Use `runtime_status` to list the task templates this host has registered.” For a task with a specific output, `runtime_execute` accepts a recipe and a verification condition. |

## Inspect results in the Web panel

Open **心智管理 → 架构** to see recent data-flow activity. Separate arrows show a qualifying R3 summary ticket entering recheck and a verified resolution being written back. The inbox shows ticket dispositions; graph activity does not establish a complete cycle.

Teams maintaining this repository can configure `mainlineBuildRoot` and enable `mainlineSourceWatch` to check the combined bundle after managed source files change. Use `runtime_status` for the latest task ID and counts of distinct target snapshots, then query the task ID for its status. Meeting the threshold can produce a candidate for review; task independence remains unknown. [Runtime configuration](packages/dsh-execution-runtime/README.md)

## Optional passage search with SAG-Wiki

`memory_search` works directly on the local memory root. Add SAG-Wiki when you also want cited passages from other indexed directories. Install SAG-Wiki, register and index the directories you want to search, then make its local API and API key available to the DSH host. The adapter accepts `SAG_API_KEY` or `DSH_SAG_API_KEY`. [SAG-Wiki project](https://github.com/Zleap-AI/SAG-Wiki) · [Official downloads](https://github.com/Zleap-AI/SAG-Wiki/releases/latest)

Ask the agent to run `memory_sag` with `action="status"` and check that your directory appears. Then search for a distinctive phrase from a known file. Open the returned source path and check the passage against the original.

## Commercial use

The combined bundle’s MIT license permits commercial use, modification, redistribution, sublicensing and sale. Include the copyright and permission notices in all copies or substantial portions you distribute. The software is provided without warranty. Separately installed tools and services have their own terms. [Bundle license](packages/dsh-mind-system/LICENSE)
