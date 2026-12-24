# RavenClaw architecture

한국어: [ARCHITECTURE.ko.md](ARCHITECTURE.ko.md)

RavenClaw is a Bun/TypeScript coding agent that reads and edits a workspace, runs a shell, and resumes after crash. It is bring-your-own-key (BYOK): there is no RavenClaw company backend, and the first public tag is BYOK-only. Hosts (Ink TUI, OpenTUI, `exec`, ACP, `serve`, Slack, Discord, SDK) do not reimplement the agent loop. They construct a `SessionEngine` and call `submitMessage`. Licensed Apache-2.0.

Related docs: [README.md](README.md), [SLASH_COMMANDS.md](SLASH_COMMANDS.md) ([한국어](SLASH_COMMANDS.ko.md)), [CONTRIBUTING.md](CONTRIBUTING.md), [docs/headless.md](docs/headless.md). Design notes live under `docs/superpowers/specs/` (implemented: [session-as-job](docs/superpowers/specs/2026-09-16-session-as-job-roadmap.md) at `ea56edd`, closeout `0ef1554`; [job-host state](docs/superpowers/specs/2026-09-17-job-host-state-roadmap.md) at `6e56764`; [rewind persist-before-reset](docs/superpowers/specs/2026-09-18-rewind-persist-and-todo-projection.md) at `048deff`; [cancel abort-pair / reset-on-resume / follow-up persist](docs/superpowers/specs/2026-09-18-cancel-reset-followup.md) at `5eefdde`; [no-job todo revert](docs/superpowers/specs/2026-09-18-no-job-todo-revert.md) at `be5a4a7`; [stream version / continuationToken](docs/superpowers/specs/2026-09-18-stream-version-token.md) at `c9c4871`; [keep-id `/clear`](docs/superpowers/specs/2026-09-18-keep-id-clear.md) at `edeb611`; [parent tree-stop](docs/superpowers/specs/2026-09-18-parent-tree-stop.md) at `9901d0e`; [rewind recovery / schema v11 / async `createSessionEngine`](docs/superpowers/specs/2026-09-20-rewind-recovery-v11.md) at `dc45aec`; [leftover-ask abort-pair](docs/superpowers/specs/2026-09-20-leftover-ask-abort-pair.md) at `067bfba`; [HTTP POST clear](docs/superpowers/specs/2026-09-20-http-post-clear.md) at `a53be93`; [Grep/Glob docker-exec](docs/superpowers/specs/2026-09-21-grep-glob-docker-exec.md) at `a52eab1`; [ignored dismiss](docs/superpowers/specs/2026-09-21-ignored-dismiss.md) at `22a55c1`; [bounded LSP depth](docs/superpowers/specs/2026-09-21-lsp-depth.md) at `6c797d1`; [instruction files `/config`](docs/superpowers/specs/2026-09-21-instruction-files-config.md) at `0a1176f`; [WorkspaceFs docker](docs/superpowers/specs/2026-09-21-workspacefs-docker.md) at `9c8d9db`; [NotebookEdit docker](docs/superpowers/specs/2026-09-21-notebookedit-docker.md) at `6d439b6`; [dismiss-on-message](docs/superpowers/specs/2026-09-21-dismiss-on-message.md) at `061d23c`; previous: [eve-inspired](docs/superpowers/specs/2026-09-15-eve-inspired-roadmap.md)). Prior-art research is in `docs/research/` ([eve](docs/research/eve-analysis.md), [y0](docs/research/y0-analysis.md)).

## Design invariants

These are product contracts. Do not soften them in hosts, tools, or docs.

1. **One `queryLoop`.** The turn loop lives in `packages/core/src/loop/query-loop.ts` and is assembled from phases in `packages/core/src/loop/phases.ts`. Hosts do not reimplement streaming, tool execution, compact, or pairing.

2. **Hosts only `submitMessage`.** The host-facing object is `SessionEngine` (`packages/core/src/loop/session-engine.ts`). A host may bind ask-user, drain a queue, or call `setModel` / `setPermissionMode` / `enqueueSteer`. It does not drive provider streams or persist tool rows itself.

3. **Persist-before-execute / pairing.** Every `tool_use` block must have a matching `tool` result before the next model request. The store is written *before* `tool.execute` runs (`runToolRound` in `phases.ts`). Crash mid-tools leaves durable incomplete/aborted/persist_failed texts, never an unpaired assistant.

4. **leftover-ask vs `dontAsk` vs `acceptEdits`.** There is no `bypass` / yolo / auto-allow-all-Bash mode. `dontAsk` is not bypass: leftover asks become denials, except in-tree `Edit` / `Write` / `ApplyPatch` and read-only tools. `Fetch` and `AskUser` stay denied under `dontAsk`. See `decidePermission` in `packages/core/src/permissions/pipeline.ts` and [docs/headless.md](docs/headless.md).

5. **The initial tool list sets an upper bound.** `model-executor.ts` intersects the initial names with currently enabled tools before each request. Newly deferred tools remain behind `ToolSearch` and `ToolCall`.

6. **Ads only on included-model sessions.** `@ravenclaw/ads` must not import `@ravenclaw/core`. The isolation test in `packages/ads/src/isolation.test.ts` forbids `@ravenclaw/core`, `ink`, and `react` in ads source. `hasPaidCapacityPlan` raises session caps; it does not silence ads.

7. **Clean-room.** Steal *contracts* from Claude Code, Freebuff, Hermes, and eve (one loop, adapters at the edge, leftover-ask, durable HITL / sandbox split). Never copy source or prompts. Builtin skills forbid the strings `Claude` and `Anthropic` (`packages/core/src/skills/builtin.test.ts`).

## Repository layout

Bun workspaces (`package.json` `"workspaces": ["packages/*"]`). Version is read from each package's `package.json` via `readPackageVersion` — do not hardcode `0.1.x` in source.

| Package | Path | Owns |
|---|---|---|
| `@ravenclaw/core` | `packages/core` | `queryLoop`, `SessionEngine`, tools, permissions, sessions (SQLite), MCP client, skills, agents, compact, cron store, prompt assembly, model catalog |
| `@ravenclaw/providers` | `packages/providers` | Anthropic Messages, OpenAI Chat Completions, OpenAI Responses, Ollama/vLLM (compat), optional included gateway |
| `@ravenclaw/ads` | `packages/ads` | Entitlement probe, house floor, feed fetch, dock layout, rotation. No core import |
| `@ravenclaw/sdk` | `packages/sdk` | `createRavenSession` — no Ink, ads, or CLI |
| `@ravenclaw/cli` | `packages/cli` | `raven` bin: Ink TUI, OpenTUI host, exec/acp/serve/slack/discord/pairing/cron |
| `@ravenclaw/tui-opentui` | `packages/tui-opentui` | Line-oriented StreamEvent view (`createOpenTuiView`) |
| `@ravenclaw/acp` | `packages/acp` | Agent Client Protocol JSON-RPC types + `createAcpServer` |
| `@ravenclaw/durable` | `packages/durable` | Opt-in sibling runtime. Own store. Not `queryLoop`. The SDK host imports it. CLI reaches it only through `createDurableSession`. |

CLI depends on core, providers, ads, acp, and tui-opentui, and depends on `@ravenclaw/sdk` only for `raven durable`. SDK depends on core, providers, and durable. SDK does not depend on CLI. Ads depends on nothing in the monorepo.

```
packages/
  core/src/
    loop/           query-loop, session-engine, phases, pairing, repair, abort, budget
    tools/          one file per tool + registry, parse (Ajv), partition
    orchestration/  Agent tool (spawns child engines), child worktrees; the only layer tools/ must not import
    permissions/    pipeline, modes, safety, rules, directories, hooks
    session/        sqlite-store, memory-store, rewind, file-history, search, deliveries
    prompt/         builder, memory, project-files, coding-posture, cache
    agent/          root + catalog specialists + disk load
    compact/        policy, prune, summarize
    mcp/            stdio/http/sse transports, tools, resources, oauth (per-server)
    skills/builtin/ twelve SKILL.md trees (gamedev nests a 74-skill catalog; cursor-pack nests a vendored MIT catalog)
    cost/models.ts  CURRENT / BUILT_INS / ALIASES
    schedule/       cron parse + jobs.json store + claim-before-execute
    gateway/        loopback HTTP helpers + HMAC webhook (used by raven serve)
  cli/src/
    index.ts        main
    args.ts         parseArgv
    engine.ts       bootCli / openEngine / createRootTools
    app.tsx         Ink TUI
    opentui-app.ts  OpenTUI host
    exec.ts / serve.ts / acp-stdio.ts
    slack/  discord/  pairing.ts
```

## Runtime topology

```mermaid
flowchart TD
  User[User] --> Host
  subgraph Hosts
    Ink[Ink TUI app.tsx]
    OT[OpenTUI opentui-app.ts]
    Exec[raven exec]
    ACP[raven acp]
    Serve[raven serve]
    Slack[raven slack]
    Discord[raven discord]
    SDK["@ravenclaw/sdk createRavenSession"]
  end
  Host --> SE["SessionEngine.submitMessage"]
  SE --> QL["queryLoop"]
  QL --> P1[beginRound]
  P1 --> P2[prepareContext]
  P2 --> P3[maybeCompact]
  P3 --> P4[assembleRequest]
  P4 --> Prov[Provider.stream]
  Prov --> P5[normalizeResponse]
  P5 --> P6[runToolRound]
  P6 --> Perm[decidePermission]
  P6 --> Tools[Tool.execute]
  P6 --> Store[(state.db WAL)]
  P6 --> P7[finalizeRound]
  P7 --> P1
```

Every host ends at the same waist. Slack and Discord are sibling CLI commands that share `createChatSessionHost` (`packages/cli/src/chat-host/session-host.ts`). They are **not** adapters plugged into `raven serve`.

## Boot path

Entry is `packages/cli/src/index.ts`. When `import.meta.main`, `main()` runs and `process.exit`s with the returned code.

1. **`parseArgv`** (`packages/cli/src/args.ts`) produces `{ cmd, flags, prompt, tui, json, … }`. The package bin is `bin/raven`, a shell script that `exec`s `bun --config=/dev/null --env-file=/dev/null src/index.ts`, because Bun would otherwise run the `preload` of a `bunfig.toml` and load `.env` files in the working directory. `bun run raven` passes the same flags. `exec`, `smoke`, and `serve` force `flags.dontAsk = true`. Interactive default is Ink unless `--tui opentui`.

2. **Key-free commands** return before `bootCli`: `help`, `version`, `sessions`, `show`, `rm`, `search`, `export`, `title`, `doctor`, `config`, `init`, `setup`, `completions`, `mcp`, `skills`, `pairing`, `trust`, and `cron` except `tick`/`watch`. See [CONTRIBUTING.md](CONTRIBUTING.md).

3. **Key-required commands** call `ensureHomeDir()` then `bootCli` (`packages/cli/src/engine.ts`):
   - Interactive / `resume` → `lockHolder: 'tui'`, `surface` defaults to `'interactive'`.
   - `exec` / `smoke` → `surface: 'headless'`, `lockHolder: 'exec'`.
   - `cron tick|watch` → `createSession: false`, `lockHolder: 'cron'`.
   - `serve` → `createSession: false`, `lockHolder: 'serve'`, `dontAsk`.
   - `slack` / `discord` → `createSession: false`, lock holders `'slack'` / `'discord'`.
   - `acp` → `createSession: false`, `lockHolder: 'acp'`, `surface: 'headless'`; leftover ask is forwarded to the editor unless `--dont-ask`.

4. **`bootCli`** then:
   - `ensureHomeDir()` creates `~/.ravenclaw/{skills,logs,tool-results}` (`packages/core/src/home.ts`).
   - `loadConfig({ home, flags })` (`packages/core/src/config.ts`).
   - `createSqliteStore(join(home, 'state.db'))`.
   - `resolveIncludedAccess` — first public release stays BYOK unless `included.enabled` is true **and** a gateway admits the session. Headless + `placementRequired` is forced BYOK so CI is not ad-funded.
   - `providerFromConfig` — included gateway or BYOK Anthropic / OpenAI-compat / Ollama / vLLM.
   - If `createSession !== false`, `openEngine` builds tools, system parts, MCP, hooks, lock, and `createSessionEngine`.

5. **`openEngine`** is the shared constructor for TUI, exec, ACP, serve, Slack, Discord, and cron fires. It:
   - Creates or reuses a `SessionRecord`.
   - `acquireSessionLock(session.id, { holderId, holderName })` unless `skipLock`.
   - `buildSystemParts({ cwd, permissionMode, bare, effort })`.
   - Builds one `TerminalBackend` (`local|docker`) and passes that same object to `createBashTool`, Grep/Glob (`createGrepTool` / `createGlobTool` via `createSessionTools`), the six file-tool factories (`createReadTool` / `createWriteTool` / `createEditTool` / `createApplyPatchTool` / `createListDirTool` / `createReadSubtreeTool`), NotebookEdit (`createNotebookEditTool` via `createRootTools`), Memory (`createMemoryTool` via `createRootTools`), and `createFileHistory(session.id, home, { backend, cwd: session.cwd })`. `createSessionEngine` still has no backend instance. Docker kind needs an image; without image, search stays host `rg`/walk, file tools stay the host WorkspaceFs jail, NotebookEdit stays host I/O after the cwd jail, Memory stays host `node:fs`, and FileHistory undo stays host. When kind+image **and** the memory file is inside `turn.cwd`, Memory bytes exec in that container; `projectCwd` outside `cwd` on docker is `Memory failed: outside workspace`.
   - Loads MCP (`loadConfiguredMcpTools`) — a failed spawn is skipped, not fatal.
   - Merges local plugins (`loadLocalPlugins`) when the host did not pass an explicit tool list.
   - Loads file hooks unless `--bare`.
   - `createSessionTools` → optional `--json-schema` (root `type: object`, added when missing) adds `StructuredOutput` → `--agent` filters via `filterChildTools` → `--add-dir` extra roots → `--allowed-tools` filter.
   - Attaches `sessionLock`, `verifyOnStop` (TUI on by default; exec/cron off unless flagged), `backgroundReview` (interactive + `review.background` + not `dontAsk` + not included).

Interactive TTY with no key runs `runFirstRun` and writes `~/.ravenclaw/.env`. `exec` and `acp` print `SETUP_HINT` instead of prompting.

## Hosts in detail

| Host | Command / entry | Lock holder | Permission default | Notes |
|---|---|---|---|---|
| Ink TUI | `raven` → `app.tsx` | `tui` | config (`default`) | Default UI |
| OpenTUI | `raven --tui opentui` → `opentui-app.ts` | `tui` | config | Line view |
| exec | `raven exec` | `exec` | **forced `dontAsk`** | One-shot; [docs/headless.md](docs/headless.md) |
| ACP | `raven acp` | `acp` | editor ask; `--dont-ask` optional | JSON-RPC on stdio |
| serve | `raven serve` | `serve` | `dontAsk` | Loopback HTTP + HMAC webhook |
| Slack | `raven slack` | `slack` | DM `default`, channel `dontAsk` | Socket Mode, allowlist |
| Discord | `raven discord` | `discord` | DM `default`, channel `dontAsk` | Gateway, pairing + ledger |
| pairing | `raven pairing` | n/a | n/a | Approve / revoke Discord DMs |
| SDK | `createRavenSession` | `sdk` | config or opt | No Ink / ads / CLI |

### Ink TUI (`packages/cli/src/app.tsx`)

Default host. React + Ink. Binds `runtime.ask` to `PermissionDialog`. Shift+Tab cycles `default → acceptEdits → plan → default` (`cyclePermissionMode`; `dontAsk` does not cycle). Escape / `/stop` abort the live turn. A second abort within 3s kills background tasks (`createSecondAbortGate`). Mid-turn typed text is queued (`message-queue.ts`); `/steer` calls `engine.enqueueSteer`. Transcript rendering windows to `TRANSCRIPT_WINDOW = 200` (`packages/cli/src/transcript.tsx`). Cron ticker every 15s (`fireDueJobs` + `fireCronJob`). Skill idle prune on the same timer. `AdDock` mounts only when `session.funding === 'included'`.

### OpenTUI (`packages/cli/src/opentui-app.ts`, `@ravenclaw/tui-opentui`)

Same `CliRuntime` and slash dispatch (`packages/cli/src/slash/dispatch.ts`). Renders via `createOpenTuiView` / `composerLine` / `permissionPromptLines` — a StreamEvent line view, not Ink. Included ads are printed as dock lines (`loadIncludedDockLines`) when funding is `included`.

### `raven exec`

`packages/cli/src/exec.ts` drains `engine.submitMessage(prompt)` and writes `text_delta` (or JSONL StreamEvents with `--json`). `status` events with `level: 'warning'` go to stderr in text mode. `args.ts` forces `dontAsk`. That is leftover-ask → deny, not bypass. In-tree `Edit`/`Write`/`ApplyPatch` proceed; leftover Bash is denied unless `.ravenclaw/permissions.json` (or user/session rules) allows it. `--tools-preset ci` only puts Bash in the pool. See [docs/headless.md](docs/headless.md).

`verifyOnStop` is **off** for exec/cron unless `--verify-on-stop` (or a cron job's `verifyOnStop: true`). TUI turns it on.

### `raven acp`

`packages/cli/src/acp-stdio.ts` + `@ravenclaw/acp`. JSON-RPC 2.0 on stdin/stdout. Methods (`packages/acp/src/protocol.ts`): `initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`, plus server→client `session/update` and `session/request_permission`. Permission timeout stops the in-process waiter and **does not persist deny** (same law as Slack/Discord durable rows). Editor Skip option (`optionId: 'ignored'`) maps to `'ignored'`; editor `cancelled` still deny; timeout still `AskWaiterExpired` leave-row. Interactive ACP defaults to editor ask (`askUserHost: true`); `--dont-ask` leaves leftover asks as denials. `session/new` can overlay MCP servers and cwd/model. ACP is a host: it still goes through `openNewSession` / `resumeRuntime` → `SessionEngine`. Spec: [`2026-09-22-hitl-skip-hosts.md`](docs/superpowers/specs/2026-09-22-hitl-skip-hosts.md).

### `raven serve`

`packages/cli/src/serve.ts`. Requires `GATEWAY_SECRET` or `RAVEN_SERVE_SECRET`. Binds loopback only: `127.0.0.1`, `localhost`, or `::1`. Non-loopback `--listen` is rejected (`serve binds loopback only`). Default `127.0.0.1:8787`.

- `GET /health` → `{ ok: true }`
- `POST /v1/turn` — `Authorization: Bearer <secret>` (`checkBearer` in `packages/core/src/gateway/http.ts`). Body `{ text, sessionKey? }`. Runs `runExec` with `closeEngine: false`. Returns `{ text, end, sessionId, notice? }`; `notice` holds `status` warnings. Session map is `$RAVENCLAW_HOME/gateway/sessions.json`.
- `GET  /v1/session/:id` — reconnect snapshot `{ id, title?, job?, jobAutoCommit, pendingAsks, lastSeq, permissionMode, live, lastEnd?, jobError?, queued, version: 1, continuationToken }` (Bearer). Reads `store.loadSession` only (does not `createSessionEngine` / does not reset). 404 if unknown (does not create). `live` is true only when a cached `liveRuntimes` engine has `liveTurnId() !== null`. `jobAutoCommit` is always a boolean. `queued` is the one-slot follow-up text or `null`. `lastEnd` / `jobError` appear when set on the session. `version` is the serve-wire protocol (`1`). `continuationToken` is an opaque tip handle (`base64url({ v:1, s, q })`) for the same cursor as `lastSeq`. `?version=` fail-closes unknown/malformed values (400). `?after=` / `?continuationToken=` on the snapshot are ignored.
- `GET  /v1/session/:id/stream` — NDJSON `{ version: 1, seq } & StreamEvent` (Bearer). Omit `after` and `continuationToken` for a live tail. `?after=<seq>` replays `seq > after` then tails. `after=0` replays from the start. `?continuationToken=` is the host-facing alias for the same cursor (`after=q`). Both resume keys on one request → 400 `resume conflict`. `?version=` fail-closes unknown/malformed values. Closing the stream is detach, not cancel.
- `POST /v1/session/:id/submit` — `{ text }` → `submitMessage({ text, turnPolicy: 'queue' })`, **202** `{ accepted, sessionId }`. Missing sessions are created with the **default** permission mode (not `dontAsk`). After the turn ends, serve may `runFollowupAfterSubmit` (in-process one-slot epilogue; skip if this submit did not write `lastEnd`).
- `POST /v1/session/:id/resolve` — `{ callId, allow }` or `{ callId, answer }` settles a live waiter first, else `applyAskAnswer`. Optional `answer` includes `'ignored'` and `'allow_always'`; disagreeing `allow`/`answer` is 400. Crash-resolve **pairs only**. Spec: [`2026-09-21-ignored-dismiss.md`](docs/superpowers/specs/2026-09-21-ignored-dismiss.md).
- `POST /v1/session/:id/cancel` — optional body `{ turnId? }`. Stale `turnId` while the parent is live → **200** `{ ok: true, status: 'no_active_turn' }` (reconnect guard; no walk). Live parent (`turnId` omitted or matching) → `abort('cancel')`, **202** `{ ok: true }` without joining `whenTreeStop`. Live cancel is tree-stop of descendants; this session’s leftover-asks abort-pair in the cancelled epilogue (I2). Idle parent with this-session leftover-asks and/or descendant leftover-asks / in-process descendant live turns is **200** `{ ok: true }` after `whenTreeStop()`. Idle parent with no work is **200** `{ ok: true, status: 'no_active_turn' }`. `abort('interrupt')` abort-pairs this session only (not tree-stop). Stream emits `cancelled, ask still pending` only if an owned unpaired row remains after this session’s I2 and the tree-stop walk (cancel path; not aborted). Spec: [`2026-09-20-leftover-ask-abort-pair.md`](docs/superpowers/specs/2026-09-20-leftover-ask-abort-pair.md).
- `POST /v1/session/:id/compact` — `compactNow()` (queues if `liveTurn !== null`).
- `POST /v1/session/:id/clear` — awaits `engine.clearKeepId()`. **200** `{ ok: true, notice: 'session cleared' }` or **200** `{ ok: false, notice }` (engine string as-is). Empty body OK; invalid JSON 400 `{ error: 'invalid json' }`. Unknown session 404; does not mint. Not 202/204. Not tree-stop (`/cancel` still owns `abortCachedDescendants` / `whenTreeStop`). Spec: [`2026-09-20-http-post-clear.md`](docs/superpowers/specs/2026-09-20-http-post-clear.md).
- `POST /v1/session/:id/pr` — optional `{ title, body }` → draft PR from the session shadow (default off; never a model turn). 200 `{ ok, notice, snapshot? }`. Missing job or dirty tree is a notice, not 5xx.
- `POST /v1/session/:id/followup` — `{ text }` → one-slot `setFollowup` (persist-then-assign); 200 `{ ok: true, queued }` or 400. `DELETE …/followup` clears the same way; 200 `{ ok: true, queued: null }`. Not `/queue`, not `SuggestFollowups`.
- `POST /v1/session/:id/edit` — `{ text }` → `rewindLast()` then `submitMessage`. Empty text → 400. Rewind refuse → 200 `{ ok: false, notice, droppedText? }`. Success → **202** `{ accepted, sessionId, notice, droppedText? }` then fire-and-forget submit (same follow-up epilogue as `/submit`).
- `GET  /v1/session/:id/diff` — finishes a pending job rewind reset first (`maybeFinishRewindReset`), then read-only job range: `baseCommitSha...HEAD` ∪ dirty via `jobDiff`. 200 `JobDiff` (`ok: true`, files with `create|update|delete|rename`) or `{ ok: false, notice }` (no job / git fail). Not a model turn. GET snapshot does not reset.
- `POST /v1/turn` stays dontAsk one-shot. Opening a session via `/v1/turn` first stamps `dontAsk`, so leftover-ask on that session is deny. No `?after=` / `?version=` / `?continuationToken=` on `/v1/turn` (query ignored).
- `POST /webhooks/<route>` — `X-Raven-Signature: t=<unix>,v1=<hmac>` (`verifyWebhookSignature`, 300s skew). Fire-and-forget 202. Webhook sessions are restricted to `safeWebhookToolNames()`: `Read`, `Grep`, `Glob`, `Fetch`, `WebSearch` (`packages/core/src/gateway/webhook.ts`).

Mailbox poller every 15s wakes a live engine with `[mailbox]` if `peekAgentMail` is non-empty. Slack and Discord are **not** serve adapters.

### `raven slack`

`packages/cli/src/slack/run.ts`. Requires `slack.enabled: true` plus `appToken` (`xapp-`) and `botToken` (`xoxb-`) in `config.yaml` (or env refs). Socket Mode (`packages/cli/src/slack/socket.ts`) — no public URL. `admitSlackEvent` (`slack/admit.ts`): bots/subtypes ignored; `allowFrom` is a hard allowlist; DMs always ok if allowlisted; channels must be in `channels`; `mentionOnly` defaults true. Lock holder is `'slack'`. DMs use `default` (leftover-ask buttons Allow / Deny / Skip (`raven_skip` → `'ignored'`); durable timeout still leaves the row; non-durable timer still deny; `SLACK_PERMISSION_TIMEOUT_MS = 120_000`); channels use `dontAsk` (non-DM still auto-deny). Shared `createChatSessionHost`. Inbound is Socket Mode (app token), not Slack signing-secret HMAC. Non-DM session keys are `raven:slack:<team>:<channel>:<threadTs||messageTs>` (the adapter always passes `threadId`). Spec: [`2026-09-22-hitl-skip-hosts.md`](docs/superpowers/specs/2026-09-22-hitl-skip-hosts.md).

### `raven discord`

`packages/cli/src/discord/run.ts`. Requires `discord.enabled: true` and `DISCORD_BOT_TOKEN`. Discord Gateway (`discord/gateway.ts`), not a webhook. Admit (`discord/admit.ts`): bots/empty ignored; allowlist **or** pairing-approved user; unapproved DMs return `pair-dm` (a 6-digit code, 10-minute TTL); channels must be listed; `mentionOnly` defaults true.

Inbound delivery ledger (`packages/core/src/session/deliveries.ts`, migration `004_deliveries.sql`): `deliveryKey('discord', messageId)` is `INSERT OR IGNORE`; duplicates are dropped. GC TTL 24h. Lock holder `'discord'`. DMs `default`, guild channels `dontAsk`. Permission asks: guild `askUser` is immediate deny; durable DMs do **not** timer-deny; the `pending_asks` row remains (`DISCORD_PERMISSION_TIMEOUT_MS` stops the in-process waiter only). DM leftover-ask text `skip`/`ignore`/`ignored` emits `'ignored'`. Combined with channel `dontAsk`, leftover-ask never reaches a human in a guild.

### `raven pairing`

`packages/cli/src/pairing.ts`. Files `$RAVENCLAW_HOME/pairing.json` and `pairing-pending.json` (mode `0600`). Platform today is Discord only.

```
raven pairing                  # list approved + pending
raven pairing approve <code>
raven pairing revoke discord <userId>
```

Unapproved DM reply is `pair with: raven pairing approve <code>`.

### `@ravenclaw/sdk` (`packages/sdk/src/index.ts`)

`createRavenSession({ cwd, home?, provider?, store?, tools?, askUser?, flags?, permissionMode?, session?, messages?, trustProject? })` returns `{ engine, store, provider, config, submit, close }`. No Ink, ads, or CLI. Default `askUser` is deny. `trustProject` defaults to false and is the only way to trust the project: the SDK does not read the CLI's list. Default store is `$RAVENCLAW_HOME/state.db`; pass `'memory'` for `createMemoryStore`. Funding is always `'byok'` — the included gateway is a CLI concern (`byokProviderFromConfig` comment).

**SDK `createRootTools` is a smaller pool than the live CLI root.** Verified against current `packages/sdk/src/index.ts`:

| In SDK `createRootTools` | Not in SDK `createRootTools` (exist in core / CLI live root) |
|---|---|
| `Read`, `Grep`, `Glob`, `ListDir`, `ReadSubtree` | `NotebookEdit` |
| `Edit`, `Write`, `ApplyPatch` | `TaskSteer` |
| `Bash`, `Skill`, `TodoWrite` | `AddDir` |
| `SessionSearch`, `Memory` | `LSP` |
| `TaskOutput`, `TaskStop` | `EnterWorktree`, `ExitWorktree` |
| `AskUser`, `SetOutput` | |
| Cron create/list/remove/setEnabled | |
| `EnterPlanMode`, `ExitPlanMode` | |
| `Fetch` / `WebSearch` only if `network` | |

`createSessionTools` then adds deferred `Fetch`/`WebSearch` + `ToolSearch`/`ToolCall` when network is off, and `createAgentTool`. Hosts that need TaskSteer / AddDir / LSP / worktree / NotebookEdit must pass their own `tools` or use the CLI.

## SessionEngine

`createSessionEngine` in `packages/core/src/loop/session-engine.ts` is `async` and returns `Promise<SessionEngine>`. When `job.pendingResetSha` is set, construct awaits `maybeFinishRewindReset` (reset-fail does not throw). Live state (not a Redux store — closures):

| Field | Role |
|---|---|
| `session` | `SessionRecord` (id, cwd, model, permissionMode, usage, compactGeneration, funding, title, prePlanMode) |
| `messages` | In-memory transcript; replaced from `turn.messages` after each `queryLoop` |
| `model` | `ModelProfile` used on the **next** `submitMessage` |
| `system` | `SystemPart[]` (stable / context / volatile) |
| `tasks` | `TaskRegistry` (background Bash + Agent) |
| `fileHistory` | Per-session undo snapshots under `$RAVENCLAW_HOME/file-history/<id>/` (host copies). `/undo` and no-job `/rewind` restore/remove through the injected `TerminalBackend` when kind+image; fail-closed (leftover row, no host fallback write); outside-cwd leftover with zero exec. Omit/local stays host. File tools record a hash of what they wrote (`recordWrite`); undo skips and names a file whose content differs. Each generation carries the ids of the user messages that start its turn. |
| `steering` | Texts from `enqueueSteer`, drained into user rows during the turn |
| `liveTurn` | The in-flight `Turn`, or `null` |
| `lifecycle` | Hooks from `hooks.json`, or a no-op when `bare` |

### `submitMessage`

Accepts a string or `{ text?, images? }`. A blank prompt without an image yields the warning `empty prompt; nothing was sent` and ends `completed`, before anything below. Sequence:

1. Cancel any detached background review.
2. Renew the session lock if present; start a 30s renew timer (`SESSION_LOCK_RENEW_MS`).
3. Rewind recovery (`maybeFinishRewindReset`) / `whenTreeStop`.
4. Idle (`liveTurn === null`) unpaired owned leftover-asks (this session + descendants) persist-then-drop `IGNORED_TEXT` via `applyAskAnswer(..., 'ignored')` and continue; persist-fail yields `pending permission ask` and does not append the user row; `liveTurn !== null` still yields `pending permission ask` and does not ignore. Quiet success (no extra status). Spec: [`2026-09-21-dismiss-on-message.md`](docs/superpowers/specs/2026-09-21-dismiss-on-message.md).
5. First call: `SessionStart` hook.
6. `UserPromptSubmit` hook — `preventContinuation` can stop the turn (`hook_stopped` or `completed`).
7. Append user message; `fileHistory.beginTurn()`.
8. Drain agent mailbox into the user text (`[mailbox]\n…`).
9. `persistUser` — on failure, re-enqueue mailbox notices and throw. The user row is not left half-written.
10. Auto-title from the first 50 chars of the first line if untitled.
11. Every 10 user turns, add `MEMORY_NUDGE` (`consider Memory`) after the prompt in requests. It is not saved.
12. `yield* queryLoop(loopOpts)`.
13. After `completed` with `turn.round >= 10` (`shouldNudgeLearn`), add `LEARN_NUDGE` (`consider /learn`) after the next prompt in the same way.
14. Upsert session (usage, compactGeneration, permissionMode, cwd).
15. Optionally start persist-detached background review (Memory/Skill/Read/Grep only, `dontAsk`, memory store, max 8 rounds, `askUser` deny). Cancelled on the next `submitMessage` / `abort` / `close`.

`finally`: `fileHistory.endTurn()`, `liveTurn = null`, stop lock renew.

### Other methods

- **`setModel(profile, provider?)`** writes `session.model = profile.id`, replaces the engine's `model` binding (and the `provider` binding when given), upserts. The in-flight `queryLoop` already closed over the previous `model` / `provider` / `turn.model`. Next turn picks up the new window, prices, `supportsThinking`, and provider. `/model` in the TUI calls this with the result of the runtime's `ModelResolver.resolve(id)`.
- **`setPermissionMode(mode)`** updates session + live turn (so leftover asks in this turn see the new mode), tracks `prePlanMode` when entering/leaving `plan`, and rewrites the volatile system line via `applyPermissionMode`.
- **`enqueueSteer(text)`** pushes onto `steering`. Drained in `prepareContext` and `finalizeRound` as user rows of their own (`midTurn: 'steer'`).
- **`bindDrainQueued(fn)`** — host `/queue`. At most one queued prompt is injected after each tool batch (`finalizeRound` → `injectQueued`).
- **`compactNow()`** runs autocompact on live or stored messages (LLM summary if `compact.llmSummarize`, else `mechanicalSummary`). May run during a live turn.
- **`clearKeepId()`** keeps `session.id` and the live engine. Refuses unpaired child leftover-asks (`pending permission ask`) before abort. If `liveTurn` is set, `abort('cancel')`s and waits for idle, then persist-first `store.clearConversation` (inactivate via `recordCompact` summary `'clear'`, delete this session’s pending asks and stream events, drain this id’s mail, upsert wiped fields). Persist fail leaves memory unchanged (`clear persist failed`). Success notice is `session cleared`. Job, worktree, lock, MCP, children, permission mode, and funding stay. Serve `POST /v1/session/:id/clear` calls this method. Hosts must still not call `openNewSession` / `close` / `mcpCloser` on this path.
- **`rewindLast()`** refuses if `liveTurn`, a running Agent task, or unpaired pending asks exist. Returns `{ ok, notice, droppedText? }` (prior last-user text when a turn was dropped, never a summary). A turn whose prompt is only part of a compaction summary is refused before anything is stored. Awaits `maybeFinishRewindReset` first when `job.pendingResetSha` is set. **Job sessions** (`session.job`) call `rewindToCheckpoint`: find the target and check that it exists (the last checkpoint that stays, also the one a summary carries; `baseCommitSha` only if nothing was compacted or cleared or HEAD is still there; else refuse), save uncommitted changes, and commits the target does not contain, under `refs/raven/rewind/<session id>/<timestamp>` (`session/save-uncommitted.ts`; a failed save refuses the rewind), persist compact `rewind` for dropped ids, upsert `job.pendingResetSha` to the target sha, then `git reset --hard` in the job worktree to the nearest earlier checkpoint sha (or `baseCommitSha`), restore that todo snapshot onto `session.todos`, clear `pendingResetSha`, and re-project `.ravenclaw/todo.json` under `originalCwd ?? cwd`. Persist fail leaves HEAD and the last user. Reset fail after the flag is written keeps `pendingResetSha` and sets `jobError`; construct / `submitMessage` / `rewindLast` / host `/diff` finishes it. If that fails at `submitMessage`, the turn does not run: it yields a `status` event with `level: 'warning'` and ends `rewind_pending` before the prompt is stored, so no later commit can be lost to the reset. Compact + flag are one SQLite write (`recordCompactAndUpsertSession`); a combined-write throw does not `git reset`. `createSessionEngine` is async and recovers when the flag is set; GET snapshot does not attach an engine. Projection fail is a notice suffix (`ok` stays true). **No-job sessions** call `rewindLastTurn`: persist a compact boundary for dropped ids, `fileHistory.undoTurn(droppedIds)` (only the dropped turn's files), drop the last user turn, then restore `session.todos` from the last remaining assistant `todoSnapshot` (sha-less stamp; omit `commitSha`) and re-project `.ravenclaw/todo.json` under `session.cwd`. Persist-first on the session row. Legacy assistants without a checkpoint leave todos unchanged. First-turn rewind with no remaining assistant sets `[]`. Projection fail is a notice suffix (`ok` stays true). `/undo` stays file-only. Serve `POST …/edit` and TUI `/retry` compose rewind then `submitMessage` (or restore the composer).
- **`setFollowup` / `clearFollowup` / `getFollowup`** — one next-turn slot on `session.followup` (schema v10). `writeFollowup` persists (`upsertSession`) before assigning memory. Hosts call `runFollowupAfterSubmit` after a real turn ends (persisted `lastEnd` only; owned leftover-asks skip); serve exposes `POST/DELETE …/followup` and GET `queued`.
- **`reloadSystem(next)`** replaces `system` for the next assemble. `/reload` rebuilds parts and calls this.
- **`abort(kind?)`** cancels background review and `abortTurn(liveTurn.abort)`. Serve cancel passes `'cancel'` (vs `'interrupt'` for steer). `abort('cancel')` is tree-stop of descendants and abort-pairs this session’s leftover-asks whether or not `liveTurn` is set. Live cancel owns this-session I2 in the cancelled epilogue; idle cancel starts leftover flight. Persist of leftover-flight and tree-stop rows starts when `whenTreeStop()` is awaited. `whenTreeStop()` returns `{ descendantWork, thisSessionWork }`. `abort('interrupt')` abort-pairs this session only (not tree-stop; parent interrupt leaves a parked child leftover-ask). Idle this-session I2 invents no `lastEnd`. Stream emits `cancelled, ask still pending` only if an owned unpaired row remains after cancel I2 + tree-stop (not on aborted). Optional `liveTurnId()` backs the serve `turnId` guard. Spec: [`2026-09-20-leftover-ask-abort-pair.md`](docs/superpowers/specs/2026-09-20-leftover-ask-abort-pair.md).
- **`close({ releaseLock? })`** fires `SessionEnd` once, then `releaseSessionLock` unless `releaseLock: false` (child agents use that).

Lock holders (`SessionLockHolderName`): `'tui' | 'serve' | 'exec' | 'cron' | 'acp' | 'sdk' | 'slack' | 'discord'`. TTL 120s, renew 30s. One live writer per session id — a second holder gets `SessionLockError`. Same `holderId` may re-acquire. Stale locks are stealable.

## queryLoop phases

The loop delegates request construction, streaming, retries and fallback to `model-executor.ts`. The result classifier in `tool-outcome.ts` keeps tool events and stored messages consistent.

`verification.ts` tracks edits and checks for one turn, including synchronous children in the same tree. A foreground check must succeed after the last detected edit. Each failed command must itself succeed on retry. After two reminders, unresolved turns end with `verification_failed` or `completed_unverified`. The CLI enables this by default. SDK callers can opt in with `flags.verifyOnStop`. Shell detection is heuristic. Keep independent CI checks and use the [coding benchmark](docs/benchmark.md) to measure task outcomes.

`queryLoop` (`packages/core/src/loop/query-loop.ts`) is a `while (true)` over eight phases. Each phase returns `{ action: 'continue' | 'break' | 'return', end? }`.

```mermaid
flowchart TD
  A[beginRound] --> B[prepareContext]
  B --> C[maybeCompact]
  C --> D[assembleRequest]
  D --> E[streamModel]
  E --> F[normalizeResponse]
  F -->|no tool_use| A
  F -->|tool_use| G[runToolRound]
  G --> H[finalizeRound]
  H --> A
```

### `beginRound`

Abort → `{ reason: 'aborted' }`. If the previous round used tools and `round >= maxRounds` and grace is unused, enter grace (one last no-tools reply) via `shouldEnterGrace` (`packages/core/src/loop/budget.ts`). Else if `round >= maxRounds` → `max_rounds`. Otherwise increment `round`, reset pending buffers, yield `round_start`.

Default `maxRounds` is 80 (`defaultConfig`). Child agents run for `min(childMaxRounds, definition.maxRounds)` rounds: config `childMaxRounds` (default 30) is a ceiling, and a catalog or disk definition's own `maxRounds` applies when lower.

### `prepareContext`

`repairRoleAlternation` on `turn.messages`. Newly inserted incomplete tool rows are persisted. Then `injectSteering()` (drain `enqueueSteer`).

### `maybeCompact`

Policy in `packages/core/src/compact/policy.ts`. With compaction on, `applyToolResultBudget` runs every round: a result over 100k chars becomes a preview before it is first sent, except a Read, which has its own cap, and a result saved to disk. The note a tool ends its own cut with does not count. Nothing else changes while the context is under the threshold, so that sent messages stay the same and the provider's prompt cache stays valid. Over it, `microcompact` first clears old Read/Grep/Glob/Bash/Agent results outside the protected tail, and the size the provider reported counts without them (except at the failure limit, where it decides as it is). If still over threshold and LLM summarize is on, `compactSummary` + `runAutocompact`. At the hard limit the turn ends with `context_full` when compaction is off, or when it cannot shrink the transcript and the provider reports no usage. Reactive compact also runs from `streamModel` on 413 / "prompt too long".

### `assembleRequest`

Grace suffix: `This is the last round; answer the user now. Do not call tools.` and `tools: []`. Non-thinking models drop `thinking` blocks. **Prefix freeze:** first call snapshots `filterToolsForTurn(state.tools, turn)` into `turn.frozenToolNames`. Later rounds reuse that list even if MCP refresh appended deferred tools. Skill `allowed-tools` frontmatter further filters the snapshot (`filterToolsForTurn` in `packages/core/src/tools/skill.ts`). Always-on despite a skill allow-list: `Skill`, `EnterPlanMode`, `ExitPlanMode`, `Agent`, `ToolCall`, `ToolSearch`.

A request starts and ends with the user role. If the history was cut before a reply, `(earlier conversation omitted)` is sent first. Adjacent user rows go out as one message with every block kept. The unsaved `consider Memory` and `consider /learn` reminders are added here, right after their prompt (`requestHints`), so they keep the same place in later requests. The Anthropic adapter throws a non-retryable `ProviderError` for a request that starts or ends with an assistant message.

`maxTokens` is `model.reserveOutputTokens` until output-token escalation.

### `streamModel`

Up to 8 tries, 500ms exponential backoff + 25% jitter. Auth 401/403 is not retryable. On abort, set `streamAborted` and continue to `normalizeResponse` (which pairs). On context overflow: one reactive compact, then `context_full`. On retryable error: if `fallbackModel` is set and unused, mark `fallbackUsed`. With `modelResolver` (cli/sdk always pass one), `resolve(fallback)`: on ok switch `state.provider`, `state.model`, `turn.model` and retry; on `ok:false` emit `fallback model <id> unavailable: <error>` and keep normal backoff on the live provider (included sessions never cross provider kind). Without a resolver, switch `turn.model` + `getModelProfile` on the same provider.

**Output-token escalation:** if the stop reason looks like max_tokens / length, there are no tool calls, and escalation has not run, bump `maxTokens` to `min(64_000, contextWindow - 1000)` and retry the stream.

Yields `text_delta`, `thinking_delta`, `tool_call`, `usage`, `stop`, and status lines (`output truncated; escalating`, `fallback model …`).

**Tool-call arguments** (`packages/providers/src/tool-calls.ts`): adapters emit calls in the order the model wrote them. A call goes out as soon as its arguments are a complete JSON object. Empty or malformed arguments wait for the end of the reply. After a known normal stop reason, empty arguments become `{}` and run, and arguments that are not a JSON object become input `{}` plus `parseError` (`message`, `raw`). After any other stop reason, or none, an incomplete or empty call gets a `parseError` too. It is dropped only when the reply hit the output limit, was withheld (`refusal`, `content_filter`), or the stream broke off. Responses reports `incomplete_details.reason` as the stop reason of an incomplete reply.

### `normalizeResponse`

Builds the assistant message from pending text / thinking / tool_calls.

**Abort path:** persist tool_use if any, `pairMissing(..., 'aborted')`, return `aborted`. Partial text-only assistant is kept in memory.

**Empty-completion ladder** (no tool_use, not aborted) — each step uses `applyMidTurnHint` → `injectMidTurnHint`:

| Condition | Cap | Status | Hint |
|---|---|---|---|
| Truncated stop | 3 | `output truncated; continuing` | Continue from where you left off |
| Thinking-only (empty text, non-empty thinking) | 2 | `thinking-only; continuing` | Continue with visible text |
| Empty text | 3, or 1 if estimated cost > $0.25 (cached tokens at the cache-read price) | `empty completion; retrying` | Continue the task. Do not apologize |
| Identical empty fingerprint as last empty | — | stop retrying | — |
| Grace used | — | return `max_rounds` | — |
| `jsonSchema` set and no `SetOutput` | 2 | `structured output required` | Call StructuredOutput now |
| `verifyOnStop` and files mutated without a test/lint Bash | 2 | `verify on stop; retrying` | Run the project's test or lint command |
| Stop hook `preventContinuation` | — | `hook_stopped` | — |
| Stop hook message on `completed` | 1 | `stop hook; continuing` | hook message |

If the reply was withheld (stop reason `refusal` or `content_filter`), none of the nudges for a truncated, empty, unstructured or unverified reply runs. A warning names the stop reason, also when the reply has tool calls, and the turn goes on or ends as it would otherwise. Upper and lower case do not matter.

Identical-fingerprint empty replies do not burn another nudge. Empty assistant rows with no persistable content are dropped (`persistAssistantOnce`).

`injectMidTurnHint` (`packages/core/src/prompt/cache.ts`) only touches the end of the conversation. If the last row is a tool result it suffixes that text, unless the result would then be over the 100k budget; otherwise it appends a user row, so the request ends with the user role. It is for notices of the harness added before the next request (blocked calls, last round). Steering and queued prompts are always rows of their own after all results of the batch, so they stay when old results are cleared. The nudges in the table above go through `applyMidTurnHint`, which always appends a row, because the last tool result may have been sent already. The reply is persisted first, then the hint. The appended row is saved with `midTurn: 'hint'` on its text block (`'steer'` for `/steer` text). Marked rows do not start a turn: `/rewind` and `/retry` drop them with the prompt before them, role repair never joins them to a prompt, and `/branch` labels them `hint` or `steer`.

### `runToolRound` — persist-before-execute

```mermaid
sequenceDiagram
  participant L as queryLoop
  participant S as SessionStore
  participant P as decidePermission
  participant T as tool.execute
  L->>S: persistToolCalls(assistant)
  alt persist failed
    L->>L: pairMissing persist_failed
    L-->>L: return persist_failed
  end
  loop each partitioned batch
    L->>P: checkPermissions + safety + mode
    alt deny / leftover-ask deny
      L->>L: permission_denied tool row
    else ask
      L->>L: permission_ask → askUser
    else allow
      L->>T: execute
      L->>L: tool_result
    end
  end
  L->>S: persistToolResults (retry → incomplete)
```

1. Push assistant if missing.
2. `persistToolCalls`. On failure: in-memory `pairMissing(..., 'persist_failed')`, return `{ reason: 'persist_failed' }`. **The tool is not executed.**
3. Load permission rules (session + `~/.ravenclaw/permissions.json` + `.ravenclaw/permissions.json`, whose `allow` rules count only in a trusted project).
4. `partitionToolCalls` (`packages/core/src/tools/partition.ts`): serial tools alone; concurrency-safe tools in parallel up to 8; mutating file tools on the same path do not share a batch. Parallel batches get a 300s merged abort.
5. `executeOneCall`: a call with `parseError` gets a `parse_failed` result with a short sample of the raw arguments, and nothing below runs. Otherwise: resolve name (including `Task`→`Agent` and other aliases in `TOOL_NAME_ALIASES`), parse (Ajv), `PreToolUse` lifecycle, `decidePermission`, serialized `askUser` (one dialog at a time), stall check, `execute`, `PostToolUse`. `interruptBehavior() === 'block'` (Read, AddDir) ignores cancel during execute.
6. After all batches: `refreshTools()` may append newly ready MCP tools (`appendDeferredMcpTools`) — they stay off the frozen prefix.
7. If abort: persist results, return `aborted`.

**Stall detection:** same `name + stableJson(input) + resultText` three times → next identical call returns `stall: same tool+args+result repeated 3 times; change approach.` without executing. A round also counts when a tool is unavailable or the entire batch fails permission or parsing checks. Two blocked rounds in ten add a change-of-approach hint to the last result, which is saved with it. Five trigger one final response without tools.

**ToolCall bridge:** `ToolCall` is on the frozen prefix. Its target must *not* be on the prefix (`toolCallTargetText`). That is how deferred MCP / network tools run without growing the default schema.

### `finalizeRound`

On a busy or locked store, `saveToolResults` waits 50 ms and retries the original rows once with the same IDs. No tool runs again. If saving fails, `persistResultsWithRetry` attempts to persist incomplete placeholders and returns `results_persist_failed`.

## Pairing / persist-before-execute

`packages/core/src/loop/pairing.ts`. Invariant: every `tool_use.id` has a `tool` message with that `toolUseId` before the next provider request.

| Reason | Constant | Text | When |
|---|---|---|---|
| `incomplete` | `INCOMPLETE_TEXT` | `incomplete: the process ended before this tool result was saved. The tool was not re-run.` | persist of real results failed; `loadSession` / `repairRoleAlternation` repair. A real result that arrives later replaces the saved row in place |
| `tools_omitted` | `TOOLS_OMITTED_TEXT` | `tools_omitted: tools were disabled on the final round; the call was not executed.` | grace + pending tool_use |
| `aborted` | `ABORTED_TEXT` | `aborted: the turn was interrupted before this tool finished.` | abort / askUser throw / leftover after abortRest |
| `persist_failed` | `PERSIST_FAILED_TEXT` | `persist_failed: the tool call could not be saved; it was not executed.` | `persistToolCalls` failed |

`resumeSession` (`packages/core/src/session/resume.ts`) calls `loadSession` then **throws** if any unpaired `tool_use` remains. `loadSession` itself is the repair path (see Sessions). `resumeRuntime` takes the session lock first and passes its holder id, so the repairs are saved. If the resume fails, the engine that was open keeps its lock and MCP connections; they are closed only after the new engine is open.

Aliases so models that emit Claude/Hermes names still resolve: `Task`→`Agent`, `read_file`→`Read`, `write_file`→`Write`, `search_files`→`Grep`, `list_dir`→`ListDir`, `list_files`→`Glob`.

## Permissions

`decidePermission` (`packages/core/src/permissions/pipeline.ts`):

```mermaid
flowchart TD
  A[deny rule match] -->|yes| DenyRule[deny reason=rule]
  A -->|no| B[tool.checkPermissions]
  B -->|deny| DenyTool
  B --> C[safetyCheck]
  C -->|deny| DenySafety
  C --> D[permission hooks]
  D -->|deny| DenyHook
  D --> E{mode == plan and mutating?}
  E -->|yes, not plan.md| DenyPlan
  E --> P{writes protected config?}
  P -->|dontAsk| DenyMode
  P -->|other modes| AskOnce[behavior ask, one-time]
  P -->|no| F{leftover == ask?}
  F -->|allow rule| AllowRule
  F --> G{mode}
  G -->|acceptEdits + in-tree Edit/Write/ApplyPatch/Memory| AllowMode
  G -->|dontAsk + Fetch/AskUser| DenyMode
  G -->|dontAsk + read-only| AllowMode
  G -->|dontAsk + in-tree edits| AllowMode
  G -->|dontAsk leftover| DenyMode
  G -->|default| AskUser[behavior ask]
```

### Modes

| Mode | Leftover-ask becomes | In-tree Edit/Write/ApplyPatch | Mutating Bash | Plan file `.ravenclaw/plan.md` |
|---|---|---|---|---|
| `default` | host `askUser` | ask (unless rule) | ask (unless clearly read-only) | ask |
| `acceptEdits` | still ask (except promoted edits) | **allow** | ask | allow if Edit/Write of plan file |
| `plan` | deny mutating (except plan file + ExitPlanMode) | deny | deny | **allow** Edit/Write of that one path |
| `dontAsk` | **deny** | **allow** | deny unless allow rule or `isReadOnlyBashCommand` | allow as in-tree write |

`dontAsk ≠ bypass`. `Fetch` and `AskUser` are explicitly denied under `dontAsk` even though they are otherwise read-only. `ExitPlanMode` is exempt from the dontAsk leftover-deny so a plan can be accepted.

Clearly read-only Bash (`isReadOnlyBashCommand` in `packages/core/src/tools/bash.ts`): `ls`, `echo`, `pwd`, `true`, `false`, `date`, `whoami`, `uname`, `cat`, `head`, `tail`, `wc`, `which`, `type`, and `git status|log|diff|show|rev-parse|branch` — no pipes, redirects, substitution or line breaks. `date` takes only `-u` and one `+FORMAT`. `cat|head|tail|wc|ls` and `git diff` ask when an argument is an absolute path, starts with `~` or has a `..` segment; the other commands ask when a glob does so. `git branch` must only list. Every git command has a list of harmless options, and any other option asks, also when it is abbreviated (`--output`, `--ext-diff`, `--textconv`, `--no-index` and `-O` are not on it). Dangerous patterns (`rm -rf /`, `curl | sh`, `dd`, `mkfs`, fork bomb) always ask. Destructive git (`push --force`, `reset --hard`, `clean -f`, `--no-verify`) asks with an extra note.

### `safetyCheck` hard-denies

`packages/core/src/permissions/safety.ts`, for `Edit` / `Write` / `ApplyPatch` only:

- any path whose components include `.git`
- credential files: `*.pem`, or `id_*` under `.ssh`
- shell rc: `~/.bashrc`, `~/.zshrc`, or a basename of those

These run after `checkPermissions` and cannot be allow-ruled away.

### Protected harness config

**Project trust** (`packages/core/src/trust.ts`). A session gets one `ProjectTrust` (`{ root, trusted }`) when it opens: the CLI decides in `finishOpenEngine`, the SDK from `trustProject`. It travels as `SessionEngineOptions.projectTrust` → `Turn.projectTrust`, and child agents inherit it. The loaders of hooks, language servers, plugins and permission rules take it as a required argument, and a turn without a decision is untrusted. `projectRoot` finds the git root by reading files and never runs git; a linked worktree counts for its main repository only if both name each other. `trust-notice.ts` lists what was ignored. The engine yields it as a warning `status` at the first `submitMessage`; TUIs show it at the start. `git-guard.ts` holds `runGit`, the only way the harness runs git in a user's repository. For an untrusted project it turns off hooks, fsmonitor, transports and submodules, and it refuses everything but reference lookups unless the repository is plain: each local setting is on the `HARMLESS` list. The Bash tool also asks if `core.hooksPath` is set or if there is a hook outside `QUIET_HOOKS`, the ones read-only commands never start. It knows the harmless options of each read-only git command. A refusal reads as an unknown state, never as a clean one. `project-state.ts` checks for symlinks before every write below `.ravenclaw` and replaces files instead of writing into them, and `safe-text.ts` escapes names from the project in notices and questions. The user's view is in [SECURITY.md](SECURITY.md#project-trust).

`Edit` / `Write` / `ApplyPatch` / `NotebookEdit` to `.ravenclaw/permissions.json`, `.ravenclaw/hooks.json`, `.ravenclaw/lsp.json`, or anything under `.ravenclaw/plugins/` or `.ravenclaw/agents/` is never auto-allowed (`writesProtectedConfig` in `safety.ts`). This applies to a `.ravenclaw` directory anywhere, follows symlinks and ignores case. Other files in `.ravenclaw/worktrees/<id>/` are ordinary files. A config file or directory that is itself a symlink also protects its target. Such links are looked up only in cwd, `projectCwd` and the turn's additional directories, and subagents do not receive the last ones: there, a write to the target of a linked `permissions.json`, `hooks.json`, `lsp.json`, `plugins/` or `agents/` by its own path counts as an ordinary write. The same names under `$RAVENCLAW_HOME`, plus its `config.yaml`, `.env`, `trusted-projects.json` and `project-permissions.json`, are protected too. So are the targets of symlinks inside `plugins/` and `agents/`, found by listing up to 1000 entries per directory. Mode promotion, allow rules and hook `allow` do not apply. `default` and `acceptEdits` ask for one-time approval, `plan` denies as usual, and every `dontAsk` form denies. One protected path makes a whole `ApplyPatch` protected.

### Extra roots

`--add-dir <path>` (repeatable) and the `AddDir` tool add directories to `turn.additionalDirectories`. `isInTreePath` then treats them like cwd for acceptEdits / dontAsk promotion.

**`/add-dir` is notice-only.** `packages/cli/src/slash/dispatch.ts` prints `this slash does not add a root; use the AddDir tool or --add-dir`. It does not call `addDirectory`.

**`/team-onboarding` (`/onboard`)** runs a frozen prompt plus mechanical `scanTeamOnboarding` JSON (`packages/core/src/onboarding/scan.ts`). **`/interview`** injects `INTERVIEW_PROMPT`. Neither is a second loop.

### Hooks

Two layers, both skipped when `--bare` / `engineOpts.bare`:

1. **Lifecycle** (`packages/core/src/hooks/lifecycle.ts`) — `~/.ravenclaw/hooks.json` and, in a trusted project, `<cwd>/.ravenclaw/hooks.json`. Events: `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `SessionStart`, `SessionEnd`, `Stop`. Commands receive JSON on stdin, 5s timeout, shell. `PreToolUse` may `preventContinuation` (deny the tool) or `updatedInput`. `PostToolUse` `preventContinuation` aborts the rest of the batch after recording a successful result. `Stop` may nudge once or stop (`hook_stopped`).

2. **Permission hooks** (`loadFileHooks` → `PreToolUse` only) feed `decidePermission`. `behavior: deny` wins; `behavior: allow` can promote a leftover-ask.

`--bare` also skips MEMORY/USER load in `buildSystemParts`.

## Tools

Registry: `createToolRegistry` (`packages/core/src/tools/registry.ts`) — last register wins on name collision. Parse: `parseWithSchema` (`packages/core/src/tools/parse.ts`) compiles Ajv validators into a `WeakMap<object, ValidateFunction>` so each schema object is compiled once.

### Default root prefix

`rootAgent.toolNames` in `packages/core/src/agent/root.ts` is the catalog list. CLI `createRootTools` / `createSessionTools` (`packages/cli/src/engine.ts`) is what a live TUI/exec session actually constructs.

| Name | In `root.ts` | On the wire by default | Notes |
|---|---|---|---|
| `Read` | yes | yes | Shares Bash’s `TerminalBackend`. Docker kind: host jail then one `backend.exec` per WorkspaceFs method; fail-closed (`Read failed:`; no host `node:fs` fallback). Turn abort throws `AbortError` / `ABORTED_TEXT`. Local omit/`kind !== 'docker'`: host WorkspaceFs jail. Streams after 256 KiB (`STREAM_AFTER = 256_000`) on the host path. |
| `Grep` | yes | yes | Shares Bash’s `TerminalBackend`. Docker kind: one `backend.exec` (POSIX walker in the container); fail-closed (`Grep failed:`; no host `rg`/walk fallback). Turn abort throws `AbortError` / `ABORTED_TEXT`. Local omit/`kind !== 'docker'`: host `rg` / `walkFiles`. |
| `Glob` | yes | yes | Same port as Grep. Docker: one exec; fail-closed (`Glob failed:`); abort → `AbortError` / `ABORTED_TEXT`. Local: host `walkFiles`. |
| `ListDir` | yes | yes | Shares Bash’s `TerminalBackend`. Docker: host jail then one `readdir` exec; fail-closed (`ListDir failed:`). Abort → `AbortError` / `ABORTED_TEXT`. Local: host WorkspaceFs jail. |
| `ReadSubtree` | yes | yes | Shares Bash’s `TerminalBackend`. Docker: host jail then one exec per `stat`/`readdir`/`readFile`; fail-closed (`ReadSubtree failed:`). Abort → `AbortError` / `ABORTED_TEXT`. Local: host WorkspaceFs jail. |
| `Edit` | yes | yes | Shares Bash’s `TerminalBackend`. Docker: host jail then one exec per WorkspaceFs method; fail-closed (`Edit failed:`). Abort → `AbortError` / `ABORTED_TEXT`. Snapshots via FileHistory (host). Local: host WorkspaceFs jail. |
| `Write` | yes | yes | Shares Bash’s `TerminalBackend`. Docker: host jail then one exec per WorkspaceFs method; fail-closed (`Write failed:`). Abort → `AbortError` / `ABORTED_TEXT`. Local: host WorkspaceFs jail. |
| `ApplyPatch` | yes | yes | Shares Bash’s `TerminalBackend`. Docker: host jail then one exec per WorkspaceFs method; fail-closed (`ApplyPatch failed:`). Abort → `AbortError` / `ABORTED_TEXT`. Local: host WorkspaceFs jail. |
| `NotebookEdit` | yes | yes (CLI) | Leftover-ask; CLI-root-only (not SDK). `acceptEdits`/`dontAsk` do not promote. Cwd jail on every backend (`NotebookEdit failed: outside workspace`). Docker kind: two `backend.exec` (`cat` then `tee`+stdin); fail-closed (`NotebookEdit failed:`; no host write). Abort → `AbortError` / `ABORTED_TEXT`. Omit/local/image-less docker: host `readFileSync`/`writeFileSync` after the jail. |
| `Bash` | yes | yes | `run_in_background` → TaskRegistry |
| `Skill` | yes | yes | |
| `Fetch` | yes | only if `tools.network` | else deferred |
| `WebSearch` | yes | only if `tools.network` | else deferred |
| `TodoWrite` | yes | yes | `.ravenclaw/todo.json` |
| `TaskOutput` / `TaskStop` / `TaskSteer` | yes | yes (CLI; SDK omits Steer) | Steer is Agent-only |
| `AskUser` | yes | yes | Headless default deny |
| `SessionSearch` | yes | yes | FTS5 |
| `Memory` | yes | yes | Leftover-ask; SDK includes Memory. Docker kind + in-tree path: WorkspaceFs exec (`stat`/`readFile`, `mkdir`, `writeFile` tee+stdin); fail-closed (`Memory failed:`; no host write). Job isolation on docker: exactly `Memory failed: outside workspace`, zero exec. Omit/local/image-less: host `node:fs` including the `projectCwd` sidecar. Abort → `AbortError` / `ABORTED_TEXT`. No `fileHistory.snapshot`. TodoWrite / Skill / file-history stay host. |
| `SetOutput` | yes | yes | Child structured result |
| `AddDir` | yes | yes (CLI) | Not in SDK |
| `ToolSearch` / `ToolCall` | yes | when anything is deferred | Frozen prefix; Call targets must be off-prefix |
| `LSP` | yes | CLI pool; hover/definition/references/implementation/typeDefinition/diagnostic; **off the wire** until `.ravenclaw/lsp.json` in a trusted project | Not in SDK |
| `EnterWorktree` / `ExitWorktree` | yes | CLI pool; **off the wire** until git worktree / session worktree | Session-level worktree |
| `CronCreate` / `CronList` / `CronDelete` / `CronSetEnabled` | yes | CLI pool; **off the wire** until `~/.ravenclaw/cron/jobs.json` | |
| `Agent` | yes | yes | Nested `createSessionEngine` |
| `EnterPlanMode` / `ExitPlanMode` | yes | yes | |

`--allowed-tools` / `--tools-preset` / `--agent` can shrink this. Plan tools stay when the allow-list is applied (`filterToolsByAllowList`).

### Exist in the tree, **not** in the default root prefix

| Tool | File | Why it is parked |
|---|---|---|
| `Sleep` | `packages/core/src/tools/sleep.ts` | Exported from core; not wired into `createRootTools` |
| `ThinkDeeply` | `packages/core/src/tools/think-deeply.ts` | Same |
| `SuggestFollowups` | `packages/core/src/tools/suggest-followups.ts` | Same |
| `TaskCreate` / `TaskGet` / `TaskList` / `TaskUpdate` | `packages/core/src/tools/task-v2.ts` | Disk task list (`.ravenclaw/tasks.json`), not the background Task* trio |
| `StructuredOutput` | `createStructuredOutputTool` | Only when `--json-schema` is set |

`modes.ts` still classifies several of these as read-only or mutating so a future wire-up does not surprise the pipeline.

### Read streaming

`packages/core/src/tools/read.ts`: files larger than 256_000 bytes (and not image / office / `.ipynb`) are **not** `readFileSync`'d. `streamUtf8LineWindow` walks lines. Images (png/jpeg/gif/webp) cap at 512_000 bytes and return `IMAGE::mediaType::base64`, which `makeToolMessage` turns into an image block. Output text is capped around 100_000 characters. Binary (NUL in first 8 KiB) is rejected.

### Bash background + Task*

`createBashTool` (`packages/core/src/tools/bash.ts`): `bash -c` in turn cwd, default timeout 120s, `interruptBehavior: 'cancel'`. Combined output over 100_000 chars is written to `$RAVENCLAW_HOME/tool-results` and a 4k preview is returned (`persistPath`). `run_in_background: true` registers a TaskRegistry task and returns the id immediately; completion enqueues mailbox mail to the parent (`formatBashMailboxNotice`).

- `TaskOutput` — read (optionally block up to `timeout`, default 30s).
- `TaskStop` — leftover-ask (saveAs session).
- `TaskSteer` — `tasks.steer` → `engine.enqueueSteer`. **Fails unless the task is a live Agent** that called `TaskRegistry.attachEngine` (`packages/core/src/tasks/registry.ts`). Bash tasks cannot be steered. Empty text fails.

### Agent children + worktree isolation

`createAgentTool` (`packages/core/src/orchestration/agent-tool.ts`; `tools/agent.ts` is a re-export shim). Nested `createSessionEngine` with `bare: true`, filtered tools from the catalog definition, empty `readFiles`. Optional `agents[]` runs children in parallel within the shared concurrency budget (see Agents catalog). `run_in_background` registers an Agent task and `attachEngine` so `TaskSteer` works; `agents[]` cannot be backgrounded.

`isolation: 'worktree'` → `prepareChildWorktree` (`packages/core/src/orchestration/worktree.ts`): `git worktree add --detach` under `<cwd>/.ravenclaw/worktrees/<childSessionId>`. On cleanup, **dirty worktree is report-only** (`dirty: true, pruned: false`). There is no auto-GC. Clean trees are `worktree remove`'d, but commits are kept first. The current tip is the work: when no surviving branch, remote branch or tag holds it, it gets a branch `raven/child-<short session id>` (`-2`, `-3` when taken), or a stacked child's shadow branch is kept; the report's `commits` row has `branch`, `count`, `head` and the `merge` command. Every other commit the worktree's HEAD reflog pointed at (reset, amend, rebase, checkout away) and nothing surviving holds is saved under `refs/raven/saved/<session id>/<n>` and reported in `leftBehind` with a command to look at it, not to merge it. A shadow branch is deleted unless it alone holds commits. If a git check fails, a ref cannot be written, or another registered worktree lies inside this one, the worktree stays and `note` says why. A child that ends in a `PersistError` gets the kept branch in the error text.

`isolation: 'none'` (default) shares cwd and, if the parent FileHistory is open, `fileHistoryOwnsTurn: false` so child writes land on the parent's undo generation.

`--worktree [name]` on the CLI (`enterSessionWorktree`) is a *session* worktree, distinct from child isolation. `EnterWorktree` / `ExitWorktree` tools wrap the same session helper. `ExitWorktree` `remove` refuses, unless `discard_changes` is true, when the tree is dirty, when no other branch, remote branch or tag holds its current commits or the commits on its own shadow branch, even with something else checked out (job auto-commits count; the message names them), when another registered worktree lies inside it, or when a check fails. Commits left behind are saved under `refs/raven/saved/` as above and named in the result; they do not block. `discard_changes` saves nothing, and still refuses when a nested worktree has uncommitted changes or commits found nowhere else.

Child model: `resolveChildModel` = `definition.model ?? turn.specialistModel ?? opts.specialistModel ?? turn.model` (included pins the parent model). `specialistModel` comes from `config.specialistModel` via `createAgentTool` opts (not `CompactPolicy`). With `opts.modelResolver`, the child's provider and profile both come from `resolve(childModel)`; `ok:false` returns `Agent failed: <error>` before any child session is created. Without it, the child keeps the parent provider and uses `resolveProfile`.

Child results are bounded (`CHILD_RESULT_CHAR_BOUND`). Child sessions have `parent_session_id`; `deleteSession` cascades in one transaction, and throws `SessionLockError` while the session, an ancestor or a descendant has an unexpired lock.

## Agents catalog

Built-ins in `packages/core/src/agent/catalog.ts`:

| id | File | Tools | maxRounds | History | Prompt |
|---|---|---|---|---|---|
| `root` | `root.ts` | full prefix above | 80 | n/a (parent) | main system parts |
| `general` | `general.ts` | Read Grep Glob ListDir Edit Write ApplyPatch Bash Skill | 30 | no | inherit parent |
| `file-finder` | `file-finder.ts` | Read Grep Glob | 8 | no | path — reason, cap 20 lines |
| `command-runner` | `command-runner.ts` | Read Bash | 2 | no | run the given command only |
| `reviewer` | `reviewer.ts` | **none** | 4 | **yes** | findings, no tools, no secrets |
| `researcher-web` | `researcher-web.ts` | WebSearch Fetch | 12 | no | search then Fetch ≥3 pages |

`root.spawnableAgents` is that specialist list. Disk agents: `~/.ravenclaw/agents/*.md` then `<cwd>/.ravenclaw/agents/*.md` (`packages/core/src/agent/load.ts`). Frontmatter `name` is the id; `allowed-tools` or default `Read, Grep, Glob`; body is `systemPrompt`; optional `model` and `maxRounds` (positive integer) frontmatter; without `maxRounds` the child runs to the `childMaxRounds` ceiling. Project disk agents override user agents with the same id. Catalog ids win over disk ids (`agentCatalog` filters extras).

### Spawn graph

- **Edges.** A call may spawn only ids in the *calling* agent's `spawnableAgents`. The root uses `rootAgent.spawnableAgents` plus every disk agent id. A child uses its own definition's list; an omitted `subagent` means `general` and is checked the same way. A miss returns `Subagent '<id>' is not spawnable`. Built-in catalog definitions have `spawnableAgents: []`, so by default children cannot spawn.
- **Caller on the turn.** `Turn.agentId` / `Turn.agentDepth` (unset = root, depth 0). The child engine builds its own turns, so the Agent tool stamps both onto every child turn through the same `bindChildTurnFields` wrapper that stamps `cwd`/`projectCwd`.
- **Depth.** Config `maxAgentDepth` (integer ≥ 1, other values ignored; default 2): root (0) spawns depth 1, depth 1 spawns depth 2, depth 2 cannot. `Agent` stays in `NESTING_DENIED`; the child pool gets the root's own Agent tool instance only when the child definition has non-empty `spawnableAgents` and its depth is below `maxAgentDepth` (`canSpawnNested`). The tool also refuses a call at the cap: `Agent failed: max agent depth <n> reached`.
- **Background is root-only.** A nested child's task registry and mailbox end with it, so at depth > 0 `run_in_background` (single, or on any `agents[]` entry) is refused before any budget slot: `Agent failed: background agents are root-only`.
- **Budget.** One counter of live children per Agent tool instance, so one per root tree (nested children get the same instance; separate sessions do not share it). Foreground single calls take 1 slot, `agents[]` reserves all its slots up front, a background agent holds 1 slot until it settles, nested children count too. Cap `MAX_PARALLEL_CHILDREN` (6). Over budget: `Agent failed: at most 6 concurrent agents (N running)`, with N the count before the rejected reservation. Slots are released in `finally`.
- **Output.** `outputMode: 'last_message'` returns the final assistant text; `'all_messages'` joins every child-authored assistant text (not the copied history preamble) with a blank line. Both are bounded by `CHILD_RESULT_CHAR_BOUND`; `SetOutput` still wins.
- **Compact.** `compactContext` (partial `CompactPolicy`) overlays the parent policy for that child's engine: `{ ...parentCompact, ...definition.compactContext }`.
- **Disk frontmatter.** `spawnable-agents` (comma/space list or YAML array, same parser as `allowed-tools`) sets `spawnableAgents`. Non-empty edges add `Agent` to `toolNames` implicitly.

`--agent <id>` starts the *root* session with that definition's tool filter (`filterChildTools`).

## Skills

Discovery (`discoverSkills` in `packages/core/src/tools/skill.ts`), later source wins on name:

1. **builtin** — `packages/core/src/skills/builtin/<name>/SKILL.md`
2. **user** — `~/.ravenclaw/skills/<name>/SKILL.md`
3. **project** — `<cwd>/.ravenclaw/skills/<name>/SKILL.md`

Twelve builtins (pinned by `builtin.test.ts`): `review`, `test`, `commit`, `debug`, `tdd`, `plan`, `frontend-design`, `mcp-builder`, `gamedev`, `game-design`, `team-design`, `cursor-pack`. Frontmatter `name` + `description` (index clips at 60 chars). `allowed-tools` becomes `turn.skillAllowedTools` for the rest of the turn. `gamedev`, `game-design`, `team-design`, and `cursor-pack` set no `allowed-tools`.

**`mcp-builder` verify path is `raven mcp tools`, not `/mcp` after `/reload`.** The skill text says so: in-session `/mcp` and `/reload` do not spawn a newly registered server. `raven mcp tools` re-reads `config.yaml` and probes.

Disabled list: `$RAVENCLAW_HOME/skills-disabled.json` (`packages/core/src/skills/disable.ts`). `/skills disable|enable` writes it. Usage / stale / archive: `skills/usage.ts` and `skills/prune.ts` (`SKILL_STALE_AFTER_MS`, archive dir). TUI idle prune is best-effort.

`raven skills [new|rm|prune] [--project]` manages user/project skill trees without a model.

`gamedev` (`packages/core/src/skills/builtin/gamedev/`) is a vendored Apache-2.0 pack: 74 catalog skills behind one router, loaded through the Skill tool at `catalog/<name>/SKILL.md`. `cursor-pack` is a vendored MIT pack (workflows, principles, MCP map) behind one router, not a marketplace. `game-design` is original prose: one page before code, then that router. `team-design` is original prose and designs project agents and skills under `.ravenclaw/`. The other eight remain original RavenClaw prose. The official Anthropic 19-skill set is **not** copied (license + kitchen-sink). Name overlap with that set is 0/19 except two clean-room skills that share names (`frontend-design`, `mcp-builder`) — see `docs/superpowers/specs/2026-09-13-official-claude-skills-gap.md`. `raven play` and `/play` serve a detected web game on `127.0.0.1` and open the OS browser. They do not capture the console or a screenshot.

## Prompt assembly

`buildSystemParts` (`packages/core/src/prompt/builder.ts`) returns three `SystemPart`s:

| Tier | Cache breakpoint | Contents |
|---|---|---|
| `stable` | yes | Identity + permission-mode contract (default / acceptEdits / plan / dontAsk). No project text |
| `context` | yes | Project files, file tree, MEMORY/USER snapshot, git branch/HEAD/dirty, coding posture |
| `volatile` | no | `cwd`, current mode, optional locale/effort, skill index |

`hashSystemParts` (`packages/core/src/prompt/cache.ts`) is sha256 of `tier\0text\0{1|0}` records. The Anthropic adapter turns the breakpoints into `cache_control`, and also marks the last block of the last message and of the user message before it. With more than 4 in total, the first system ones are left out.

A cached prompt is a prefix, so a request has to repeat what the one before it sent. Only compaction (with cleared results), overflow recovery, `/rewind`, `/clear`, `/branch`, and a change of model, tools or system prompt may break that. `/mode` changes the `volatile` part. A resumed session can also differ: it builds the system prompt again and loads original results, without the unsaved reminders or the text of an interrupted reply. The wire contract tests (`packages/sdk/src/wire-contract-prefix.ts`) check the rule.

**MEMORY.md / USER.md** (`packages/core/src/prompt/memory.ts`): 8_000 chars/file, 16_000 total. Load order: `~/.ravenclaw/USER.md`, `~/.ravenclaw/MEMORY.md`, `<cwd>/USER.md`, `<cwd>/MEMORY.md`, `<cwd>/.ravenclaw/USER.md`, `<cwd>/.ravenclaw/MEMORY.md`. `--bare` skips this.

**Project instructions** (`packages/core/src/prompt/project-files.ts`): walk cwd toward root collecting `AGENTS.md`, `RAVEN.md`, `CLAUDE.md`, `.ravenclaw/RAVEN.md`, `RAVEN.local.md`, `AGENTS.local.md`, and `.ravenclaw/rules/*`. `@include` lines expand (realpath-confined). Caps: 40k/file, 60k total. `config.yaml` `instructionFiles` (`claude` | `agents-fallback` | `both`, default `both`) filters `AGENTS.md` / `AGENTS.local.md` vs `CLAUDE.md`; `agents-fallback` is per directory; RavenClaw-native `RAVEN.md` / rules always load. `/config instructions` persists the mode.

**Coding posture** (`packages/core/src/prompt/coding-posture.ts`): detect bun/pnpm/yarn/npm/cargo/go/python from lockfiles; list `verify:` commands from exact script names (`test`, `lint`, `typecheck`, …) and `test:`/`lint:` prefixes. Used by verify-on-stop nudges.

**Subdir AGENTS.md:** after a tool that touched a path, `loadNearestSubdirAgents` may append a one-shot notice (`SUBDIR_AGENTS_CHAR_CAP`), once per directory per turn (`turn.injectedAgentsDirs`).

**TUI transcript window** is 200 rows (`TRANSCRIPT_WINDOW` in `packages/cli/src/transcript.tsx`). That is a *render* cap, not a model-context cap. Model context is compact/prune.

## Compact / prune / summarize

`defaultCompactPolicy` (`packages/core/src/compact/policy.ts`):

- `autoCompactBuffer: 13_000`, `blockingBufferWhenManual: 3_000`
- `protectLastMessages: 20`
- restore caps: 5 recent files × 5k, 50k total; skills 5k × 25k total
- `maxConsecutiveFailures: 3`
- `llmSummarize: false` in the policy object; **config default is `true`** (`defaultConfig.compact.llmSummarize`). `compactPolicyFromConfig` overlays config onto the policy.
- cache-expiry compact: 1h idle and ≥2000 estimated tokens

The soft threshold is `contextWindow - reserveOutputTokens - autoCompactBuffer`, but at least half of `contextWindow - reserveOutputTokens` (that floor never exceeds the hard limit). It is compared with the last reported usage and with the estimate, whichever is larger. A server that reports no usage is judged on the estimate alone. After a compaction, only usage reported since then counts. Below the hard limit including reserved output, wait for new messages worth 20% of the soft threshold (at least 1,024 estimated tokens). Each request can still recover once from a provider context overflow.

A compaction that does not make the transcript smaller counts toward `maxConsecutiveFailures`. Todo and plan notes that are only written again (below) do not count as savings here; whether the turn may go on is judged on the whole transcript. After that many failures in a row, compaction stops until the hard limit is reached, where it is tried once more. Usage reported since the last compaction decides whether the hard limit is reached; the estimate decides only when there is none. With compaction off, the turn ends there with `context_full`. When compaction cannot make the transcript smaller, the request is still sent if usage was reported, because the provider may accept it and an overflow has its own recovery. Without reported usage the turn ends with `context_full`.

`mechanicalSummary` lists user text clips and tool names + path/command/pattern. `compactSummary` asks the provider for a factual span summary (1024 max tokens). An earlier summary goes into the next one with up to 8,000 characters: the oldest lines of tools are dropped first, then the middle of the rest. No cut splits a surrogate pair (`cut-text.ts`). If the kept tail has no prompt, the summary row also carries the last prompt word for word (`prompt` block, up to 20,000 characters, less for small windows, with a note when it is cut) over all later compactions of the turn. `compactTranscript` (`compact/prune.ts`) is the one sequence behind `maybeCompact`, reactive compaction and `/compact`. If `protectLastMessages` covers every row, or the rows it keeps are over the hard limit by the estimate, `/compact`, a provider overflow and `maybeCompact` at the hard limit keep only about a third of the rows, unless there is nothing but prompts and summaries to cut. In a transcript of 12 rows or more they keep still fewer until the estimate fits. A store refuses a compaction whose first kept row also belongs to another branch (`SHARED_WITH_BRANCH`). `runAutocompact` writes a compact boundary and inserts the summary as a user row (marked `summary`, so it never counts as a prompt), followed by a short assistant row when the kept tail starts with a user row (`buildPostCompactMessages` in `repair.ts`). The first tail row then follows the summary; older rows stay active but leave the path.

Todos, plan, recent files and skills are restored as one user row at the end (`midTurn: 'hint'`, `restored: true`). It is stored in its own write after the splice: if that write fails, or a tool call still waits for its result, the compaction stands without the notes. The next compaction takes the old row off the path (`dropIds`) and writes a new one. File and skill notes are carried over within the same caps, unless the kept conversation has a newer Read or Skill of the same thing, the file's mtime differs from the one at the Read (or none was recorded), a rule now denies reading the file, or the skill is disabled or gone. A new Read whose file changed since is not restored either. Failed calls are ignored, and a Read with `offset` or `limit` does not replace a full copy of an unchanged file. Search and `listBranchNodes` leave these rows out. `selectCompactSpan` picks the tail: it starts at a row the store has on its path, so rows that were never stored cannot make the splice fail.

An error that stops `maybeCompact` is a `status` event with `level: 'warning'`, once per turn for the same message. A `/compact` queued during a turn that fails is reported the same way after the turn, which keeps its own end reason.

`nearCompact` drives the TUI status hint (within 2000 tokens of threshold, or usage ≥ 80% of usable window).

## Sessions

SQLite WAL at `$RAVENCLAW_HOME/state.db` (`PRAGMA journal_mode = WAL`, `busy_timeout = 5000`, `foreign_keys = ON` in `packages/core/src/session/sqlite-store.ts`). Schema version **11**:

| Version | File | Adds |
|---|---|---|
| 1 | `migrations/001_init.sql` | `meta`, `sessions`, `messages`, `compact_boundaries`, `permission_rules` |
| 2 | `002_fts5.sql` | `messages_fts` FTS5 — **always applied**, fail-open on query |
| 3 | `003_agent_mail.sql` | `agent_mail` mailbox + `session_locks` |
| 4 | `004_deliveries.sql` | inbound delivery ledger |
| 5 | `005_pending_asks.sql` | `pending_asks` (one row per `call_id`) |
| 6 | `006_read_mtime.sql` | `messages.read_mtime_ms` |
| 7 | `007_session_todos.sql` | `sessions.todos_json` |
| 8 | `008_session_job.sql` | `sessions.job_json`, `sessions.job_auto_commit`, `messages.checkpoint_json` |
| 9 | `009_stream_events.sql` | `stream_events` (serve `seq` / `?after=`) |
| 10 | `010_session_host_state.sql` | `sessions.last_end_json`, `sessions.job_error`, `sessions.followup_text` |
| 11 | `011_pending_reset_sha.sql` | `sessions.pending_reset_sha` (copied from `job_json.pendingResetSha`; dual-write) |

`applyAskAnswer(callId, allow|deny|allow_always|ignored)` is the only non-`submitMessage` host entry. It pairs a parked leftover-ask and does not start a model turn. Parked `'ignored'` writes `IGNORED_TEXT` then drops (no execute) and still does not start a turn; a **new user message** is the dismiss-on-message trigger. Unknown answers are `'unmatched'` and do not execute. `resumeSession` treats pending `callId`s as paired-for-resume.

`sessions.funding` is `'byok' | 'included'`. `messages.active` is 0 after compact/rewind. `persistAssistant` **refuses** rows that contain `tool_use` — those go through `persistToolCalls` only.

**`loadSession(id)` does not write.** It loads active messages and runs `repairRoleAlternation` (pairs missing tool_use with `INCOMPLETE_TEXT`) on the returned copy, so an observer cannot hide the result of a tool another process is running. **`loadSession(id, { lockHolderId })`** also saves the repairs at the end of the path, in the same transaction as the read, and throws `SessionLockError` when that holder does not have the session lock. **`loadMessages`** returns the stored messages without repair. Tests in `load-ownership.test.ts` pin this split.

FTS5 indexes message body (not tool dumps as the primary search surface). `raven search` / `/search` / `SessionSearch` use it. `search --all` drops the cwd filter.

**Rewind vs undo:** `/undo` is `fileHistory.undo()` only (restore/remove files from the last closed generation). When Bash is actually docker (kind+image) and FileHistory was injected with that backend, restore/remove of workspace files runs in that container; fail-closed (leftover row, no host fallback write); outside-cwd leftover with zero exec. Omit/local stays host `writeFileSync` / `unlinkSync`. `/rewind` depends on the session: with a job record it is `rewindToCheckpoint` (save uncommitted changes and dropped commits under `refs/raven/rewind/`, persist compact `rewind`, write `job.pendingResetSha`, then `git reset --hard` in the worktree, restore `session.todos`, clear the flag, re-project project `.ravenclaw/todo.json`; crash mid-reset is finished on construct / the next `submitMessage` / `rewindLast` / host `/diff` via `maybeFinishRewindReset`); without a job it is file-history undo of the dropped turn **plus** drop the last user turn, persist a compact boundary, and restore `session.todos` from the remaining assistant `todoSnapshot` (re-project `todo.json`; legacy unstamped assistants leave todos). Both refuse an open generation / live turn (`a turn is in progress`).

File history copies pre-images under `$RAVENCLAW_HOME/file-history/<sessionId>/0001…` on the host. `turnWriteCount()` feeds verify-on-stop.

`createMemoryStore` is the in-memory twin (SDK `store: 'memory'`, background review). Same pairing repair and lock rules on `loadSession`.

## Providers

`packages/providers/src/registry.ts` `createProvider`:

| `provider` | Class | Default base | Key |
|---|---|---|---|
| `anthropic` | `AnthropicMessagesProvider` | Anthropic Messages API | `ANTHROPIC_API_KEY` |
| `openai_compat` | `OpenAICompatProvider` | `OPENAI_BASE_URL` or OpenAI | `OPENAI_API_KEY` |
| `ollama` | `OpenAICompatProvider` id=`ollama` | `http://127.0.0.1:11434/v1` | optional `OLLAMA_API_KEY` (defaults `ollama`) |
| `vllm` | `OpenAICompatProvider` id=`vllm` | `http://127.0.0.1:8000/v1` | `VLLM_API_KEY` or `OPENAI_API_KEY` (defaults `vllm`) |
| `orcarouter` | `OpenAICompatProvider` id=`orcarouter` | `https://api.orcarouter.ai/v1` (`ORCAROUTER_BASE_URL` optional) | `ORCAROUTER_API_KEY` |
| `openai_responses` | `OpenAIResponsesProvider` | OpenAI Responses | used internally / tests |
| `included` | `createIncludedGatewayProvider` | `included.gatewayUrl` | `RAVENCLAW_INCLUDED_TOKEN` |

`TokenUsage.input` leaves out cached tokens on every provider, so the prompt size is `input + cacheRead + cacheWrite` (`promptTokens`). Chat Completions requests send `stream_options: { include_usage: true }`. If a server rejects that field with 400 or 422, the request is sent once more without it, and the provider instance stops sending it. The output limit goes out as `max_completion_tokens` to `api.openai.com` and as `max_tokens` to other servers. A 400 or 422 that says the field is unknown or unsupported, or names the other field, is retried once with the other name, which the instance keeps if the retry succeeds. A value that is too high is not retried. If the retry gets a 400 or 422 too, the first error is reported.

Model ids are **opaque pass-through**. RavenClaw does not rewrite them to a remote catalog and does not fetch vendor `/models` at runtime.

Catalog: `packages/core/src/cost/models.ts`.

- `CURRENT` — role pointers (`default` / `strong` / `fast`) per family (`anthropic` | `openai`).
- `BUILT_INS` — context window, 5-minute cache prices, `supportsThinking`.
- `ALIASES` — prefixed / dated / nicknames → canonical id.
- **`defaultModelId(family, role)` is the only production API for defaults.** `defaultConfig()`, `defaultModelForProvider()`, and the OpenAI Responses fallback all call it. Do not paste snapshot strings into `config.ts` or README-as-defaults.

Unknown ids → `conservativeProfile`: 32k window, $0, `supportsThinking: false`. yaml may override `contextWindow` and `prices.<id>.{input,output,cacheRead,cacheWrite}`. **`supportsThinking` is table-only** — yaml cannot flip it (`getModelProfile` always keeps `base.supportsThinking`).

Snapshot as of 2026-09 (this tree):

| Role | Anthropic | OpenAI |
|---|---|---|
| default | `claude-sonnet-5` | `gpt-5.6-terra` |
| strong | `claude-opus-5` | `gpt-6-astra` |
| fast | `claude-haiku-4-5` | `gpt-5.6-luna` |

Also in `BUILT_INS`: `claude-fable-5-1`; `gpt-5.6-sol` (alias `gpt-5.6` / `openai/gpt-5.6`). Legacy rows kept: `anthropic/claude-sonnet-4`, `anthropic/claude-opus-4`, `openai/gpt-4o`, `openai/gpt-4o-mini`. Dated/prefixed aliases (`claude-haiku-4-5-20251001`, `anthropic/claude-sonnet-5`, …) resolve to the same profile.

Ollama default model `llama3.2`; vLLM `local-model`. OrcaRouter default model `orcarouter/auto`. Calls whose host is `api.orcarouter.ai` also send `HTTP-Referer: https://github.com/YeonwooSung/RavenClaw` and `X-Title: RavenClaw`. Other hosts do not. `ORCAROUTER_API_KEY` does not override Anthropic, Ollama, vLLM, or OpenAI during env inference.

`/model <id>` → `runtime.modelResolver.resolve(id)` (`packages/core/src/model/resolve.ts`; one resolver per opened engine, BYOK factory `byokProviderFactory` from `@ravenclaw/providers`) → `setModel(profile, provider)`. On `ok:false` (e.g. cross-kind under `included`, missing key) the notice is `model <id>: <error>` and nothing switches. Live in-flight `queryLoop` is not mutated.

## MCP

Transports (`packages/core/src/mcp/`): stdio (`createStdioMcpTransport`), http, sse (`createHttpMcpTransport`). Configured in `config.yaml` `mcp.servers[]` (`name`, `type?`, `command`/`args`/`env`, or `url`/`headers`, optional `tools` / `excludeTools`, optional per-server `oauth`).

`loadConfiguredMcpTools` (`packages/cli/src/mcp.ts`): each server is a slot (`connecting` / `ready` / `dead` / `failed`). **Failed spawn or list is skipped**; errors become `runtime.mcpErrors` and a status line, not a boot failure. `refresh()` retries a server that did not start, up to 3 tries in all: the second with the next refresh, the last at least 60s later. The error stays until a try succeeds. It waits 2.5s at most, and not at all for a server whose last try timed out. `/resume` builds a new pool and starts over. `refresh()` returns newly ready tools for `appendDeferredMcpTools`.

**stdio framing** is the MCP standard: one UTF-8 JSON-RPC message per line on stdin/stdout. Lines that are not JSON are ignored, a line over 64 MB ends the server; stderr is free for logs. There is no fallback to LSP-style `Content-Length` headers: a server that speaks only that is not a standard MCP server and times out. The LSP client keeps its own framing (`packages/core/src/lsp/framing.ts`).

**Startup:** servers start concurrently. `initialize` (with `notifications/initialized`) and `tools/list` (all pages) have 30s each, on every transport, and so has `resources/list` when `ListMcpResources` calls it. A server that times out, exits or fails is skipped and its process is ended. A browser OAuth login happens before that clock starts.

**Process** (`packages/cli/src/mcp-process.ts`): each stdio server leads its own process group. Shutdown closes stdin, then sends SIGTERM and SIGKILL to the whole group. If a server exits or closes its output later, pending and later calls fail at once with `MCP server "<name>" exited with code N: <stderr>`; its slot becomes `failed`. It is not restarted automatically, because it may have held state the model relies on. The error says how to start it again: `/resume` in a TUI, a new session elsewhere. ACP ends the servers of all its sessions when stdin closes. `ListMcpResources` prints one `<server>  failed: <reason>` line for such a server. Quoted server text is at most 500 characters, and configured secrets of 6 or more characters are replaced with `[redacted]`: `env` and `headers` values, values of secret-looking flags and headers (`-H "Authorization: …"`) in `args`, URL query values and userinfo, and stored OAuth tokens.

**Server requests:** `ping` is answered with `{}` and `elicitation/create` goes to the host; anything else is `Method not found`.

**Builtin names win collisions** (`mergeToolPool`). MCP tools are deferred (`isEnabled` false until `turn.unlockedToolNames` via ToolSearch). Ready servers also expose `ListMcpResources` / `ReadMcpResource` (`packages/core/src/mcp/resources.ts`), likewise deferred.

OAuth (`packages/core/src/mcp/oauth.ts`) is **per-server PKCE** stored under `$RAVENCLAW_HOME/mcp-oauth/<server>.json` (0700 dir, 0600 file). There is **no company OAuth broker**. Headless elicitation cancels (`dontAsk` or no `askUserHost`).

Local plugins (`packages/core/src/plugins/load.ts`): `~/.ravenclaw/plugins/*/plugin.json` and, in a trusted project, `<cwd>/.ravenclaw/plugins/*/plugin.json`. Each tool spec is a spawned command. Merged into the MCP pool (so they are also deferred / name-losers against builtins).

`raven mcp list` prints config. `raven mcp tools` (alias `probe`) actually spawns and lists names.

## Cron

Store: `~/.ravenclaw/cron/jobs.json` (`createJsonCronStore`, mkdir lock at `jobs.json.lock`, 200ms wait, 5s stale). Schedule (`packages/core/src/schedule/cron.ts`):

- 5-field UTC cron (`min hour dom month dow`), plus `@hourly` / `@daily`
- `every <n>s|m|h` with **minimum 15s** (`MIN_INTERVAL_MS`)

`fireDueJobs` **claims before execute** (`store.claimDue` sets `runningUntil`, lease 2h). A crash leaves the lease; another tick will not double-fire until it expires. Fires run `dontAsk` via `cronFireSessionRuntime` (`packages/cli/src/cron-fire.ts`). Optional `preScript` (30s), `skipMemory` → `bare`, `verifyOnStop`, `timeoutMs` clamped 15s–1h (default 10 min).

TUI ticker 15s in both Ink (`app.tsx`) and OpenTUI (`opentui-app.ts`). `raven cron watch` is the same interval. `raven cron tick` is once.

## Local gateway vs Slack/Discord vs included gateway

Three different “gateways” that must not be conflated:

| Surface | What it is | Ads? | Permission |
|---|---|---|---|
| `raven serve` | Loopback HTTP + HMAC webhook for *your* automation | No (headless + `placementRequired` stays BYOK) | `dontAsk`; webhook tool-safe subset |
| `raven slack` / `raven discord` | First-party chat hosts, Socket Mode / Gateway | No (headless surface) | DM leftover-ask; channels `dontAsk` |
| Included-model gateway | Optional `included.gatewayUrl` when `included.enabled: true` | **Yes**, if the session is stamped `funding: 'included'` | Same leftover-ask rules as any session |

`resolveIncludedAccess` (`packages/cli/src/engine.ts`):

- `included.enabled !== true` → BYOK. First public release default.
- Probe `GET {gateway}/v1/entitlement` (`packages/ads/src/entitlement.ts`, 2s timeout).
- `placementRequired && surface === 'headless'` → not admitted (exec, smoke, acp, cron fire, serve, slack, discord stay BYOK).
- Local ledger `$RAVENCLAW_HOME/included-usage.json` unless the probe returns `remainingSessions` (gateway-metered).
- `hasPaidCapacityPlan` multiplies / replaces the cap; **does not silence ads** (comment in `engine.ts` and house copy in `packages/ads/src/house.ts`).
- Resume of an `included` session **never falls back to BYOK** (`IncludedResumeError`). Re-run when the gateway is up, or start a new BYOK session.

Ads dock (`packages/cli/src/ad-dock.tsx`, `included-ads.ts`) mounts only when `funding === 'included'`. Empty `ads.feedUrl` → house floor only.

## Config resolution

`loadConfig` (`packages/core/src/config.ts`):

**Provider / model choice:** flags > `config.yaml` > env inference (`ANTHROPIC_API_KEY` → anthropic, `OLLAMA_HOST` → ollama, `VLLM_BASE_URL` → vllm, `OPENAI_API_KEY`/`OPENAI_BASE_URL` → openai_compat, else `ORCAROUTER_API_KEY` → orcarouter). `ORCAROUTER_BASE_URL` alone does not select a provider. Env still supplies the secret. `--provider` also sets `preferByok` so an included gateway is not used when the user named a BYOK provider.

**Permission mode:** `--dont-ask` wins, else `--permission-mode`, else yaml, else `default`.

Home is `$RAVENCLAW_HOME` or `~/.ravenclaw/`. Secrets belong in `~/.ravenclaw/.env` (mode 0600). Slack/Discord tokens accept `$ENV` / `${ENV}` refs.

`--cwd`, `--effort`, `--bare`, `--add-dir`, `--allowed-tools`, `--json-schema`, `--agent`, `--fallback-model`, `--worktree`, `--verify-on-stop`, `--listen` are flags on `ConfigFlags`.

## Data persistence map

| Path | What |
|---|---|
| `$RAVENCLAW_HOME/state.db` (+ `-wal`/`-shm`) | Sessions, messages, FTS5, mail, deliveries, session locks, session permission rules |
| `$RAVENCLAW_HOME/config.yaml` | Provider, model, modes, `instructionFiles`, MCP, slack/discord, ads, included, terminal, review |
| `$RAVENCLAW_HOME/.env` | API keys (0600) |
| `$RAVENCLAW_HOME/USER.md`, `MEMORY.md` | User / agent memory (also project copies) |
| `$RAVENCLAW_HOME/permissions.json` | User allow/deny rules |
| `$RAVENCLAW_HOME/hooks.json` | User lifecycle hooks |
| `$RAVENCLAW_HOME/trusted-projects.json` | Projects trusted with `raven trust` (0600) |
| `$RAVENCLAW_HOME/project-permissions.json` | Project-scope "always allow" of untrusted projects, by project root (0600) |
| `$RAVENCLAW_HOME/skills/`, `skills-disabled.json` | User skills + disable list |
| `$RAVENCLAW_HOME/agents/*.md` | User disk agents |
| `$RAVENCLAW_HOME/plugins/*/plugin.json` | User plugins |
| `$RAVENCLAW_HOME/cron/jobs.json` | Scheduled jobs |
| `$RAVENCLAW_HOME/pairing.json`, `pairing-pending.json` | Discord DM pairing (0600) |
| `$RAVENCLAW_HOME/gateway/sessions.json` | serve / chat session-key → id map |
| `$RAVENCLAW_HOME/included-usage.json` | Local included-session day count |
| `$RAVENCLAW_HOME/mcp-oauth/<server>.json` | Per-server OAuth tokens |
| `$RAVENCLAW_HOME/file-history/<sessionId>/` | Undo snapshots |
| `$RAVENCLAW_HOME/tool-results/` | Large Bash / tool persist files |
| `$RAVENCLAW_HOME/logs/ravenclaw.log` | Structured events, 5 MiB × 2 rotates |
| `$RAVENCLAW_HOME/prompt-history.jsonl` | TUI ↑↓ history |
| `<cwd>/.ravenclaw/` | Project `permissions.json`, `hooks.json`, `skills/`, `agents/`, `plugins/`, `rules/`, `plan.md`, `todo.json`, `tasks.json`, `MEMORY.md`/`USER.md`/`RAVEN.md`, `worktrees/` |
| `<cwd>/AGENTS.md` (and CLAUDE.md / RAVEN.md) | Project instructions |

## Extension points

See [CONTRIBUTING.md](CONTRIBUTING.md) for the checklist. Short map:

| Add a… | Where |
|---|---|
| Tool | Implement in `packages/core/src/tools/<name>.ts`, export from `packages/core/src/index.ts`, wire into CLI `createRootTools` (and SDK if it belongs there). Pairing tests must stay green. Prefer `isEnabled` / ToolSearch over growing the default prefix |
| Host | New `raven` command in `args.ts` + `index.ts` **before** `bootCli` if key-free. Construct via `bootCli` / `openEngine` / `createSessionEngine`. Call `submitMessage` only |
| Slash | `SLASH_COMMANDS` in `packages/cli/src/commands.ts`, handle in `slash/dispatch.ts` **and** both TUIs if the command is TUI-local. Update README in the same PR |
| Skill | `packages/core/src/skills/builtin/<name>/SKILL.md` (frontmatter `name` + `description`, no vendor brand strings) or user/project trees via `raven skills new` |
| Model generation | **Only** `packages/core/src/cost/models.ts`: `BUILT_INS` row, point `CURRENT`, add `ALIASES`, update `models.test.ts` pointer assertions and README table |
| CLI command | `parseArgv` + `index.ts` + `HELP_TEXT` + `COMPLETION_COMMANDS` + parse/behavior tests |

## Explicit non-goals / kitchen-sink stop

These are closed doors, not a backlog.

- **No 25 chat adapters.** Slack and Discord exist. Telegram, Relay/Portal, voice, and a museum of networks do not.
- **No Electron desktop.**
- **No plugin marketplace.** Local `plugin.json` + MCP servers are the extension surface.
- **No computer-use.**
- **No “Pro = no ads”.** `hasPaidCapacityPlan` raises included caps. Ads still fund the compute floor. BYOK never shows ads.
- **No `execute_code` / child kernel RPC.** Highest cost-curve idea in the roadmap; not started. Skills + Bash + MCP cover the job.
- **No official 19-skill copy** from `anthropics/skills`. License and kitchen-sink. Twelve builtins: eight original RavenClaw prose skills, plus `game-design` and `team-design` as original prose, plus vendored Apache-2.0 `gamedev` (74 catalog skills behind one router), plus `cursor-pack`, a vendored MIT pack (workflows, principles, MCP map) behind one router, not a marketplace. The official 19 are still not copied.
- **No `bypass` / yolo / auto-allow-all-Bash.** `dontAsk` is leftover-deny.
- **No host-local query loop.** If a host needs a new turn behavior, it belongs in `phases.ts`. `@ravenclaw/durable` (`packages/durable`) is an opt-in sibling runtime with its own store. Default CLI sessions, `createRavenSession`, ACP, and HTTP still enter turns only through `queryLoop`. `raven durable` calls `createDurableSession` and does not call `queryLoop` or open `state.db`. This package is not a host-local query loop. `decidePermission` does not promote Bash. After that call, this host's `dontAsk` runs ordinary leftover Bash. Commands matched by `matchesDangerousPattern` or `matchesDestructiveGit` stay `permission_denied`. `queryLoop` hosts stay unchanged.
- **Convergence direction.** Durable remains the opt-in runtime; the core loop is not replaced. Shared policy modules (permission rules via `loadPermissionRules`, name-based replay classification via `isReadOnlyToolName`) live in core and are consumed by the SDK adapter (`packages/sdk/src/durable.ts`), so deny rules apply in durable and replay safety never depends on calling `isReadOnly` with a fake input.
- **No silent BYOK fallback** for an included session.

Parked / honest-notice (exist, but are not the product waist): `/add-dir` and `/effort` slashes (notice-only), Sleep / ThinkDeeply / SuggestFollowups / Task v2 (in tree, not default prefix), SDK smaller tool pool, included gateway (opt-in, disabled by default), background review (off unless `review.background: true`).
