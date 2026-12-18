# Coding benchmark

The runner creates a temporary Git repository and SDK SQLite home per case. Each case exposes only source files to the agent. A separate process evaluates generated JavaScript with a timeout. The parent checks behavior against expected outputs, required files and unrelated changes. Passing requires all checks. The SDK tool list allows file inspection and editing. Shell commands and subagents are excluded.

Use a disposable, isolated environment for live runs. Node's VM and a temporary directory do not provide a security boundary for model-generated code. Use a limited provider key and keep unrelated credentials and files out of the environment.

## Run

Install workspace dependencies, Bun, Git and Node.js. Run local tests without a provider.

```sh
bun test scripts/benchmark.test.ts
```

For live runs, export the environment variables for exactly one SDK-supported provider and set MODEL to its model ID. Each live invocation can incur charges. Begin with one case.

```sh
bun scripts/benchmark.ts bug-1 "$MODEL"
bun scripts/benchmark.ts resume "$MODEL"
bun scripts/benchmark.ts all "$MODEL" > results.jsonl
```

The runner prints one JSON record per case and returns a nonzero exit code if any case fails. Compare pass rates over identical case IDs. Inspect the model, reasons for ending each turn, elapsed milliseconds and usage counters separately. Usage sums the SDK's streamed turn counters. It may omit auxiliary calls such as compaction and should not be used for billing. The hidden grader decides success independently of model claims and end reasons.

## Coverage

The 100 cases are parameterized variants of small JS tasks. Report group scores alongside the aggregate. Variants share templates and cannot measure broad real-world repository performance on their own.

| Group | Count | Check |
| --- | ---: | --- |
| bug | 20 | Numeric boundary cases, including negative multiples |
| feature | 20 | Shared policy function and bounded score across two files |
| recovery | 15 | Receive a missing requirement from an integration failure and retry |
| refactor | 15 | Preserve behavior while replacing conditional code with Math.max |
| search | 10 | Locate one tenant in 400 scripts and preserve its identifier |
| context | 10 | Retain a deferred requirement through synthetic history and forced compaction |
| resume | 10 | Complete a planned edit after closing and reopening SQLite and the session |

The resume scenario simulates a clean interruption. The context scenario inserts unrelated turns so the original requirement leaves the protected tail. Offline tests use scripted providers for recovery, resume and compaction and validate the grading rules against known solutions and unchanged baselines.
