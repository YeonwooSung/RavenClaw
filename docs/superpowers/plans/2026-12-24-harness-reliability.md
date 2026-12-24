# Harness Reliability Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Fix the defects confirmed in the 2026-12-24 harness review: permission bypasses, broken core features, loss of user work, wire-protocol errors, and the missing checks that let them ship.

**Architecture:** Local fixes inside the existing design. One `queryLoop`, `SessionEngine` as the only host-facing object, one permission pipeline. No new runtime.

**Tech Stack:** Bun, TypeScript, bun:test, bun:sqlite.

**Spec:** none separate. The requirements below are the authority.

## Global Constraints

- Keep the "Design invariants" and "Explicit non-goals" in ARCHITECTURE.md. No bypass/yolo mode.
- TDD: every fix starts with a test that fails for the stated reason.
- Tests use temp directories and temp HOME/RAVENCLAW_HOME. Never touch the real ~/.ravenclaw. No live model calls.
- No `any`, `@ts-ignore` or `@ts-expect-error` in production code.
- Must run on Bun 1.1.29 (CI) and current Bun.
- Do not edit `packages/core/src/skills/builtin/cursor-pack/catalog` (vendored).
- Update docs a change makes wrong, English and Korean copies both (ARCHITECTURE, SLASH_COMMANDS). Do not edit CHANGELOG.md until Task 14.
- Builtin skill files must not contain the strings `Claude` or `Anthropic`.
- Existing tests may change only when they encode the defect being fixed; name each one in the report.

---

### Task 1: Read-only Bash check and protected harness config

**Files:** `packages/core/src/tools/bash.ts`, `packages/core/src/permissions/pipeline.ts`, `packages/core/src/permissions/safety.ts`, their tests, `packages/core/src/permissions/pipeline.test.ts`.

**Defects:** `isReadOnlyBashCommand("ls\nrm -rf ~/x")` is true. So are `git branch -D main`, `git diff --output=a.ts`, `cat ~/.ssh/id_rsa`. In `acceptEdits`/`dontAsk`, Write/Edit/ApplyPatch to `.ravenclaw/permissions.json` is auto-allowed, so the agent can grant itself permissions.

**Requirements:**
- [ ] `isReadOnlyBashCommand` returns false for any command containing `\n` or `\r` after trimming.
- [ ] `git branch` is read-only only when it lists: no positional branch name unless with `--list`/`-l`/`--contains`/`--merged`/`--no-merged`/`--points-at`, and no mutating flag (`-d -D -m -M -c -C -f -u --delete --move --copy --force --set-upstream-to --unset-upstream --edit-description`, including `=value` forms, bundled short flags and long-option abbreviations).
- [ ] `git diff|log|show` is not read-only with `--output` (or an abbreviation such as `--outpu`), `--ext-diff`, `--textconv` or `--no-index`.
- [ ] `cat|head|tail|wc|ls` is not read-only if any argument starts with `/` or `~`, or has a `..` path segment, including quoted forms and `--opt=/path`. Those fall back to the normal ask.
- [ ] Ordinary uses stay allowed: `ls -la src`, `cat README.md`, `head -n 20 a.ts`, `git status`, `git log --oneline -5`, `git diff HEAD~1 -- src/a.ts`, `git branch`, `git branch -a`, `git show HEAD:src/a.ts`.
- [ ] Protected harness config: `.ravenclaw/permissions.json`, `.ravenclaw/hooks.json`, `.ravenclaw/lsp.json`, anything under `.ravenclaw/plugins/` or `.ravenclaw/agents/`, relative to cwd, projectCwd or any additional directory, resolved through symlinks and case-insensitively. Edit/Write/ApplyPatch/NotebookEdit to any of them is never auto-allowed: not by mode promotion, not by an allow rule, not by a hook `allow`. Interactive modes ask; every `dontAsk` form denies. An ApplyPatch touching one protected path among others is treated as protected.
- [ ] `.ravenclaw/plan.md`, `MEMORY.md`, `USER.md` and todo files behave as before.

### Task 2: Complete engine wrappers and safe flight cleanup

**Files:** `packages/core/src/log.ts`, `packages/cli/src/engine.ts` (`attachRavenclawLog`), `packages/cli/src/serve.ts` (the flight helper near line 60), tests.

**Defects:** both log wrappers hand-copy `SessionEngine` and omit `branchAt`, `setFollowup`, `clearFollowup`, `getFollowup`, so `/follow` and `/branch <n>` throw in the real CLI and serve's followup route returns 400. In serve, `void task.finally(...)` leaves a rejected promise unhandled, so `GET /v1/session/nope/stream` with a valid token ends the process.

**Requirements:**
- [ ] One shared delegation helper in core, used by both wrappers, that forwards every `SessionEngine` member and takes overrides for `submitMessage` and `close`. Adding a member to `SessionEngine` must not require editing a wrapper. `session` stays a live getter.
- [ ] A test that boots through `openEngine`/`bootCli` with a fake provider or dummy key and asserts that every function and getter of the unwrapped engine exists on the wrapped one, and that `/follow text`, `/follow`, `/follow clear` and `/branch <n>` work via `dispatchSharedSlash`.
- [ ] Serve `POST`/`DELETE /v1/session/:id/followup` work against the real wrapper.
- [ ] The flight cleanup never creates an unhandled rejection; the caller still gets the original one. Search the repo for the same `void x.finally(` pattern on promises that can reject and fix those too.
- [ ] A test that would fail on an unhandled rejection for an unknown session stream and for a submit to a new session id. Slack/Discord share this helper; keep them working.

### Task 3: Search limits and overflow detection

**Files:** `packages/core/src/tools/glob.ts`, `grep.ts`, `read-subtree.ts` if it shares the helper, the sandbox search path, `packages/core/src/loop/model-executor.ts`, tests.

**Defects:** Glob walks only 200 files and then applies the pattern, so existing files return an empty string with no notice. Grep without rg has the same limit, and with rg, output over the buffer or a timeout silently falls back to the capped walker and can return nothing. `CONTEXT_OVERFLOW` does not match the documented `prompt is too long: N tokens > M maximum`.

**Requirements:**
- [ ] Glob matches while walking. The 200 limit applies to matches, not files visited. Visited files are bounded by a separate constant of at least 50,000, and the walk checks the abort signal.
- [ ] When any limit cuts results, Glob and Grep say so in the returned text and say how to narrow the search. No match returns explicit text such as `No files matched.` / `No matches.`; a missing search path is reported as such. Update anything that relied on an empty string.
- [ ] Grep's walker searches past the first 200 files; the limit applies to files with hits. If rg exceeds its buffer or times out, return the partial matches with a notice instead of falling back silently.
- [ ] The Docker search path follows the same rules.
- [ ] Overflow detection matches `prompt is too long`, `prompt too long`, `context length`, `context_length_exceeded`, `maximum context length`, `too many tokens`, `input is too long`, `exceeds the context window` and status 413. It must not match `max_tokens` validation errors or rate-limit messages such as `too many tokens per minute`.
- [ ] A loop test in which the provider rejects with the Anthropic wording and the turn recovers by compacting.

### Task 4: Keep committed work in child and session worktrees

**Files:** `packages/core/src/orchestration/worktree.ts`, `packages/core/src/orchestration/agent-tool.ts`, `packages/core/src/tools/session-worktree.ts`, tests.

**Defect:** cleanup checks only `git status`. A child that commits looks clean, so its worktree is removed and, with a parent job, its branch is deleted. `ExitWorktree remove` has the same gap.

**Requirements:**
- [ ] Child cleanup compares HEAD with the recorded base commit. With new commits, nothing is lost: a detached worktree gets a branch `raven/child-<short session id>` at HEAD before the clean worktree is removed; an existing shadow branch is kept. If the branch cannot be created, keep the worktree.
- [ ] The report to the parent and the Agent result name the branch, the commit count and the HEAD SHA, and say how to merge.
- [ ] Also covers commits on a branch the child itself created or checked out: they stay reachable.
- [ ] `ExitWorktree remove` without `discard` refuses when there are commits not reachable from the base branch or any other branch, naming them. With `discard: true` it removes as before. `jobAutoCommit` commits count.
- [ ] Unchanged children are still cleaned up. Any git error while checking means keep, never delete.

### Task 5: Rewind and undo must not lose work

**Files:** `packages/core/src/session/rewind.ts`, `file-history.ts`, `sqlite-store.ts`, `memory-store.ts`, `packages/core/src/loop/session-engine.ts`, tests, SLASH_COMMANDS docs.

**Defects:** (a) job `/rewind` runs `git reset --hard` without looking at uncommitted work or the checkpoint's `dirty` flag. (b) `/rewind` of a chat-only turn undoes an older turn's files. (c) `/undo` overwrites files the user edited after the agent did, and deletes user-rewritten files. (d) on SQLite, `/rewind` works once and fails after `/compact` or `/clear`, because it reuses a `(session_id, generation)` key; the memory store hides this.

**Requirements:**
- [ ] (a) If the job worktree has uncommitted changes, first save them as a commit reachable from `refs/raven/rewind/<session id>/<timestamp>`, including untracked non-ignored files, without changing the user's index semantics or running hooks. The notice names the ref. If saving fails, refuse to reset. When the target checkpoint is `dirty: true`, the notice also says that its uncommitted edits are not part of the checkpoint. The crash-resume path (`pendingResetSha`) follows the same rule.
- [ ] (b) Rewind restores only the files of the dropped turn. A turn without file changes restores nothing.
- [ ] (c) File history records a hash of the content after the agent's last write in the turn. On undo or rewind, a file whose current content differs is skipped, left untouched and named in the notice. Applies to host and Docker paths.
- [ ] (d) Rewind works repeatedly and after `/compact` and `/clear` on SQLite, for jobs too. Existing databases keep working. The memory store enforces the same uniqueness as SQLite.
- [ ] Store-parity tests run the same rewind sequence on both stores.

### Task 6: Reading a session must not rewrite it

**Files:** `packages/core/src/session/sqlite-store.ts`, `memory-store.ts`, `packages/core/src/types.ts`, `packages/cli/src/resume.ts`, `packages/cli/src/serve.ts`, `packages/cli/src/engine.ts` (`resumeRuntime`), tests.

**Defect:** `loadSession` writes repair rows for unpaired tool calls. `raven show`, `export`, `title`, `rm`, serve `GET /session` and `resumeRuntime` (before it takes the lock) call it on sessions a live process owns. The `incomplete` row wins and the real tool result is hidden forever. `raven rm` also deletes a session another live process has locked.

**Requirements:**
- [ ] Readers get repaired messages in memory without any write. Persisting repairs happens only for the caller that owns the session lock.
- [ ] `resumeRuntime` acquires the lock before a persisting load; if the lock is held it fails as it does today, with no writes.
- [ ] If a real tool result arrives after an `incomplete` repair row for the same call, the real result wins on later loads.
- [ ] `raven rm` refuses while a live, unexpired lock exists and says who holds it. Deletion is one transaction.
- [ ] A two-store test on one database file reproduces the original loss and passes.

### Task 7: Requests must start and end with a user turn

**Files:** `packages/core/src/prompt/cache.ts`, `packages/core/src/loop/phases.ts`, `packages/core/src/loop/repair.ts`, `packages/providers/src/anthropic.ts`, tests.

**Defects:** verify-on-stop, truncation, schema and Stop-hook nudges are suffixed to an earlier tool row or to the assistant row, so the next request ends with an assistant message. Current Claude models reject that with a 400, ending the turn as `model_error`. Compaction can also produce a transcript that starts with an assistant row.

**Requirements:**
- [ ] When the last message is an assistant message, a hint is appended as a new user message, not merged into earlier rows. When the last message is a tool result or a user message, it is added there or after it, so the request ends with the user role on the wire.
- [ ] Hints never modify a row that is not the last one.
- [ ] Persist-before-execute, pairing and role-alternation repair still hold; the synthetic user row survives reload and is marked or worded so that `/rewind` still drops the whole real user turn, and titles, `/retry` and branch lists do not treat it as user input.
- [ ] After compaction and after repair the first message has the user role, for both the mechanical and the model summary.
- [ ] The Anthropic adapter throws a clear non-retryable error for a request that would start or end with an assistant message, rather than silently rewriting it.
- [ ] Loop tests for each nudge kind check the exact messages sent.

### Task 8: Tool calls with empty or malformed arguments

**Files:** `packages/providers/src/anthropic.ts`, `openai-compat.ts`, `responses.ts`, `packages/core/src/types.ts`, `packages/core/src/loop/model-executor.ts`, `phases.ts`, tests.

**Defect:** a call with empty arguments (`ExitPlanMode`, `ListDir`, no-argument MCP tools) or malformed JSON is dropped without an error, and the turn can end `completed`.

**Requirements:**
- [ ] Empty or whitespace-only arguments at the end of a call become `{}` and the call runs normally.
- [ ] Malformed arguments on a finished call still produce a tool call, with input `{}` and an explicit parse-error field on the chunk. The loop does not run hooks, permissions or `execute` for it; it returns a failed tool result with the parse error and a clipped sample of the raw text, so the model can retry. Pairing and persistence hold.
- [ ] A call cut off by the output limit keeps today's truncation handling and never runs.
- [ ] Parallel Chat Completions calls without `index` are kept apart by id.
- [ ] Do not reparse the whole argument string on every delta.
- [ ] Tests for all three adapters plus loop tests.

### Task 9: Token usage on OpenAI-style providers

**Files:** `packages/providers/src/openai-compat.ts`, `responses.ts`, `packages/core/src/compact/policy.ts`, `packages/core/src/loop/phases.ts`, tests.

**Defects:** Chat Completions requests omit `stream_options.include_usage`, so servers report no usage, cost shows $0 and there is no token anchor. Without an anchor the policy ends the turn as `context_full` instead of compacting. Cached tokens are counted in both `input` and `cacheRead`. Fixing the first without the last would trigger early compaction, so they ship together.

**Requirements:**
- [ ] Send `stream_options: { include_usage: true }`. Handle the final usage chunk with an empty `choices` array, including when it arrives after `finish_reason`, and `usage: null` on earlier chunks.
- [ ] If a server rejects the request with a 400 naming `stream_options`, retry once without it and remember that for the provider instance.
- [ ] `TokenUsage.input` excludes cached reads and cache writes in both adapters, never below 0, so `input + cacheRead + cacheWrite` equals the prompt tokens.
- [ ] Without an anchor, the policy compacts on the estimate at the same threshold, and returns `context_full` only when compaction is disabled, exhausted or cannot reduce the transcript.
- [ ] Tests for cost, anchor size, and a loop run that compacts with no usage reported.

### Task 10: MCP stdio framing and startup timeouts

**Files:** `packages/core/src/mcp/client.ts`, `packages/cli/src/mcp.ts`, `packages/cli/src/fixtures/mcp-*.ts`, tests, root `package.json` and `bun.lock` for the dev dependency, ARCHITECTURE docs.

**Defect:** the stdio transport uses LSP `Content-Length` headers. MCP requires newline-delimited JSON. No standard server completes the handshake, and startup waits forever.

**Requirements:**
- [ ] Write one JSON message per line; read newline-delimited UTF-8, tolerating CRLF, chunk splits inside a multibyte character, and non-JSON lines (ignored).
- [ ] Fixtures speak the standard framing. LSP keeps its own framing.
- [ ] `initialize` and `tools/list` have a 30 s default timeout each. A server that times out, exits or fails is skipped with an entry in `mcpErrors`, its process is killed, and the other servers still load. Servers start concurrently.
- [ ] When a stdio server exits, pending and later calls reject at once with an error naming the server.
- [ ] Integration test against a server built with the official `@modelcontextprotocol/sdk` (root devDependency, pinned exact version): initialize, list, call, and a server that never answers.

### Task 11: Typecheck in CI

**Files:** root `package.json`, `bun.lock`, new root `tsconfig.json`, `.github/workflows/ci.yml`, CONTRIBUTING.md, source files with errors.

**Defect:** the strict base config is never run. A trial run with old Bun types gave 208 errors in non-test source, most of them type-version noise or `exactOptionalPropertyTypes`.

**Requirements:**
- [ ] Pinned exact dev dependencies `typescript` and `@types/bun`, a `typecheck` script, and a CI step in the `test` job.
- [ ] Covers all non-test `packages/*/src` and `scripts`, excluding `packages/core/src/skills/builtin`. No strict option is turned off.
- [ ] Zero errors, fixed without `any`, `@ts-ignore`, `@ts-expect-error` or casts that hide a real mismatch. Behaviour stays the same; if an error is a real bug, fix it with a test and list it in the report.
- [ ] Test files may stay excluded; say so in CONTRIBUTING.md.

### Task 12: Loop-to-wire contract tests

**Files:** new `packages/core/src/loop/wire-contract.test.ts` or, if core must not import providers, `packages/sdk/src/wire-contract.test.ts`; helpers beside it.

**Goal:** the defects in Tasks 3, 7, 8 and 9 passed every test because the loop was tested with fake providers and adapters were tested alone.

**Requirements:**
- [ ] Run the real `queryLoop`/`SessionEngine` through the real Anthropic, Chat Completions and Responses adapters with a mocked `fetch` that validates each request like the vendor would and returns a 400 on a violation. Anthropic: first and last message are user, roles alternate after merging, every tool_use has its tool_result in the next message, no empty text blocks, at most 4 cache breakpoints, tool schemas have `type: object`. OpenAI: every tool call answered, no orphan tool messages, `include_usage` present.
- [ ] Scenarios: tool round, parallel tools, verify-on-stop nudge, truncation nudge, schema nudge, Stop hook, overflow then compact, proactive compact, malformed arguments, abort then resume, steering during a turn.
- [ ] The validators themselves are tested against known-bad requests. A violation found here is fixed in this task if small, otherwise reported.

### Task 13: Cache the conversation on Anthropic

**Files:** `packages/providers/src/anthropic.ts`, `packages/core/src/loop/phases.ts`, `packages/core/src/compact/prune.ts`, tests, ARCHITECTURE docs.

**Defects:** `cache_control` is set only on system parts, so the history is billed at the full input rate every round. `microcompact` also rewrites old tool results every round even at low context use, which would break the cached prefix.

**Requirements:**
- [ ] Put breakpoints on the last content block of the last message and of the previous user-role message, keeping the total at 4 or fewer including system parts. Never on thinking or empty text blocks. Other providers' payloads do not change.
- [ ] `microcompact` runs only when the compaction decision is not `skip`. The per-result budget still applies every round and gives the same bytes each time.
- [ ] A Read result at Read's own cap must not be shrunk by the per-result budget (Read returns about 100,050 characters, the budget cuts anything over 100,000 to 800).
- [ ] Test over 5+ tool rounds: each request's messages, ignoring `cache_control`, are a byte-identical prefix of the next.

### Task 14: Do not run a repository's code before it is trusted

**Files:** `packages/cli/src/index.ts` and the package `bin`, new `packages/core/src/trust.ts`, loaders in `permissions/rules.ts`, `permissions/load-hooks.ts`, `hooks/lifecycle.ts`, `lsp/client.ts`, `plugins/load.ts`, CLI args/help/completions, SDK and other hosts as needed, README, SECURITY.md, docs/headless.md, `.github/actions/raven-exec`, ARCHITECTURE docs, CHANGELOG.md for the whole branch.

**Defects:** Bun auto-loads `.env` and `bunfig.toml` from the working directory, so a repository can run a preload or redirect `RAVENCLAW_HOME` and API base URLs just by being the cwd. Project `hooks.json`, `lsp.json`, `plugins/` and allow rules take effect with no trust step.

**Requirements:**
- [ ] Starting `raven` through the `bun run raven` script, the package bin and the packed CLI does not execute a cwd `bunfig.toml` preload and does not take values from a cwd `.env`. Verify by experiment on current Bun and state what was checked for 1.1.29. The home `.env` and real environment variables still work.
- [ ] Trust store `<RAVENCLAW_HOME>/trusted-projects.json`, mode 0600, keyed by realpath of the git root, or of the cwd outside git. A malformed file means nothing is trusted.
- [ ] In an untrusted project the project's hooks, lsp config, plugins and `allow` rules are ignored. Project `deny` rules, AGENTS.md/CLAUDE.md, skills and agents still load. Home-level config is unaffected.
- [ ] If something was ignored, every CLI host prints or shows one notice naming the files and how to trust. Nothing is shown when the project has none of them.
- [ ] `raven trust [--revoke|--list]`, no key needed. `--trust-project` trusts for one run without storing. No environment variable enables trust. The setting cannot come from project files.
- [ ] Child agents, cron, serve, ACP, Slack and Discord use the same check for the session's project; worktrees of a trusted repository are trusted.
- [ ] Trusting covers later changes to those files; document that. SDK: an explicit `trustProject` option, default false, documented.
- [ ] The CI recipe and composite action pass `--trust-project` where they rely on project rules, with a warning about pull requests from forks.
- [ ] CHANGELOG "Unreleased" section for all tasks, with breaking changes listed first: MCP framing, workspace trust, search result text.
