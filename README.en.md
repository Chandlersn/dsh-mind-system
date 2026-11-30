# DSH Mind System

[简体中文](README.md)

DSH Mind System gives a DeepSeek Harness agent tools to investigate recurring problems, retrieve decisions from earlier sessions, and run tasks with explicit acceptance checks. Install one bundle to load all six components into a DSH profile. The agent can use each component independently.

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

| Component | Example request in a DSH conversation |
| --- | --- |
| [Agent Mind](packages/dsh-agent-mind/) | “Use `mind_signals` to show which signal matched my last request.” |
| [CLIS](packages/dsh-clis/) | “Adding workers briefly reduces the queue, then it grows again. Use `clis_classify` to identify plausible causes and tell me what observation would distinguish them.” |
| [Meta Framework](packages/dsh-meta-framework/) | “Use `meta_reframe` to reconsider our question about queue length. Which assumptions would change the diagnosis?” |
| [Memory Manager](packages/dsh-memory-manager/README.en.md) | “Use `memory_search` to find our previous queue-sizing decision, then read the original entry and quote its rationale.” |
| [Valves](packages/dsh-valves/) | “Use `valve_metrics` to report how many candidates were evaluated and why some were skipped.” |
| [Execution Runtime](packages/dsh-execution-runtime/) | “Use `runtime_status` to list the task templates this host has registered.” For a task with a specific output, `runtime_execute` accepts a recipe and a verification condition. |

## Inspect results in the Web panel

Open **心智管理 → 架构**. Select a missing piece of evidence above the diagram to jump to its weekly review details. Separate arrows show a qualifying R3 summary ticket entering recheck and a verified resolution being written back. The inbox counts show each ticket’s current disposition in aggregate.

Teams maintaining this repository can configure `mainlineBuildRoot` and enable `mainlineSourceWatch` to check the combined bundle after managed source files change. Expand the latest automatic build’s task ID to inspect its recorded phases and exit codes. The learning section counts distinct target snapshots for the current implementation version and shows whether they meet the threshold for proposing a repair rule. [Runtime configuration](packages/dsh-execution-runtime/README.md)

## Optional passage search with SAG-Wiki

`memory_search` works directly on the local memory root. Add SAG-Wiki when you also want cited passages from other indexed directories. Install SAG-Wiki, register and index the directories you want to search, then make its local API and API key available to the DSH host. The adapter accepts `SAG_API_KEY` or `DSH_SAG_API_KEY`. [SAG-Wiki project](https://github.com/Zleap-AI/SAG-Wiki) · [Official downloads](https://github.com/Zleap-AI/SAG-Wiki/releases/latest)

Ask the agent to run `memory_sag` with `action="status"` and check that your directory appears. Then search for a distinctive phrase from a known file. Open the returned source path and check the passage against the original.

## Commercial use

The combined bundle’s MIT license permits commercial use, modification, redistribution, sublicensing and sale. Include the copyright and permission notices in all copies or substantial portions you distribute. The software is provided without warranty. Separately installed tools and services have their own terms. [Bundle license](packages/dsh-mind-system/LICENSE)
