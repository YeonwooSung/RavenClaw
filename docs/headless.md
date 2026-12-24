# Headless permissions (`raven exec`)

`raven exec` (and `serve` / cron fires) force `dontAsk`. Interactive `raven acp` defaults to `default` so the editor can answer leftover asks; pass `--dont-ask` for unattended ACP. That is **not** `bypass`. Leftover asks become denials. There is no yolo / auto-allow-all-Bash mode.

**Trust comes first.** Project `allow` rules, hooks, plugins and language servers are ignored until the project is trusted ([SECURITY.md](../SECURITY.md#project-trust)). `exec` then prints a warning on stderr, or as one `status` event with `level: "warning"` under `--json`. Use `raven trust` on your own machine and `--trust-project` in CI.

## What `dontAsk` allows

- Read-only tools (`Read`, `Grep`, `Glob`, `ListDir`, `ReadSubtree`, `Skill`, …)
- In-tree `Edit` / `Write` / `ApplyPatch` (path under the session cwd or an `--add-dir` root)
- Bash that `checkPermissions` already allows (clearly read-only commands such as `echo` / `ls`)
- Bash that a **project, user, or session allow rule** matches (project rules only in a trusted project)

## What `dontAsk` still denies

- Leftover mutating Bash (`bun test`, `curl | sh`, anything that still asks)
- Out-of-tree writes (symlink escapes, `../outside`)
- File-tool writes to `.ravenclaw/permissions.json`, `hooks.json`, `lsp.json`, `plugins/` or `agents/`, or to those names, `config.yaml`, `.env`, `trusted-projects.json` or `project-permissions.json` in `$RAVENCLAW_HOME`, even with an allow rule or hook
- Leftover-ask `Fetch` and `AskUser` (network / host prompt — not auto-allowed just because they are read-only)
- Other leftover-ask mutators (`NotebookEdit`, `Agent`, plugins, …)

`--tools-preset ci` only **puts Bash in the tool pool**. It does not auto-allow commands. Seed a project rule:

```json
[{ "tool": "Bash", "spec": { "command": "bun test" }, "behavior": "allow" }]
```

Write that array to `.ravenclaw/permissions.json`. Prefix match: `bun test` also allows `bun test packages/core`.

## Recipe

```bash
# optional: restrict the pool (omit --allowed-tools to use the preset)
raven exec --dont-ask --tools-preset ci --trust-project "run bun test"
```

`--trust-project` trusts the project of the working directory for this run and stores nothing. It covers child agents. It does not cover cron jobs, resumed sessions or ACP sessions in other projects; run `raven trust` there.

Without the flag, read-only git commands can also need approval in a GitHub Actions checkout, which `--dont-ask` denies. `actions/checkout` v6 and newer keep the token in a separate file and add an `includeIf` entry for it to the repository's git configuration, and RavenClaw does not follow such an entry in a project that is not trusted. `persist-credentials: false` avoids the entry.

**Do not use `--trust-project` on pull requests from forks.** The author of the pull request writes the hooks and allow rules that then run in your job, with its secrets and token. This matters most for `pull_request_target` and `workflow_run`, which have secrets even for forks. For those, leave the flag out and put the rules you need in `$RAVENCLAW_HOME/permissions.json` outside the checkout. Even then, an allowed command such as `bun test` runs the pull request's code.

`--tools-preset` is `read` | `write` | `ci` and fills `--allowed-tools` only when that flag is unset.

| Preset | Pool |
|---|---|
| `read` | Read, Grep, Glob, ListDir, ReadSubtree, Skill |
| `write` | read + Edit, Write, ApplyPatch, NotebookEdit |
| `ci` | write + Bash (still needs an allow rule under `dontAsk`) |

`--allowed-tools Read,Grep` always wins if both flags are present.

## Optional Docker sandbox

When Bash is actually docker (backend **and** image), allowed Bash, Grep/Glob, Read/Write/Edit/ApplyPatch/ListDir/ReadSubtree, NotebookEdit bytes, in-tree Memory (`.ravenclaw/MEMORY.md` / `USER.md` inside `turn.cwd`), and `/undo` / no-job `/rewind` restore/remove `docker run` in that container (`-v cwd:cwd -w cwd`). NotebookEdit is two execs (`cat` then `tee`+stdin). Memory uses WorkspaceFs (`stat`/`readFile`, `mkdir`, `tee`+stdin). Job isolation (`projectCwd` outside `cwd`) on docker is `Memory failed: outside workspace` with no exec and no host write. Snapshot backups stay host copies under `$RAVENCLAW_HOME/file-history/<id>/`. Omit, local, or `createTerminalBackend('docker')` without an image keeps Grep/Glob on host `rg`/walk, file tools on the host WorkspaceFs jail, NotebookEdit on host `readFileSync`/`writeFileSync` after the cwd jail, Memory on host `node:fs` (including the `projectCwd` sidecar), and FileHistory undo on the host. It is not a substitute for `dontAsk`. Do **not** treat this as docker-exec for TodoWrite or Skill.

```yaml
# ~/.ravenclaw/config.yaml
terminal:
  backend: docker
  image: bash:5
```

Use it when you want process isolation for the Bash that a project rule already allowed. It is not a substitute for `dontAsk` or for seeding `permissions.json`.

## Verify-on-stop (`--verify-on-stop`)

Verification is enabled by default in the CLI, including `exec` and cron. After detected changes, the loop asks the model to check the latest version up to twice. The model needs Bash access and permission for the selected command. A check must run in the foreground and exit zero. A failed check must be retried with the same command.

If verification is unresolved at completion, `exec` returns nonzero. Inspect `round_end.end.reason` in JSON output for `verification_failed` or `completed_unverified`. A failed cron job stores the reason in `lastError`, and a tick with any failed job returns nonzero.

To opt out when another process handles verification, use `raven exec --no-verify-on-stop "implement the fix"` or `raven cron add every 30m --no-verify-on-stop "update generated files"`. A stored job setting takes precedence over the session default.

Recognition uses command names and exit codes. Prefer simple commands like `bun run test`. Complex shell expressions may be unrecognized. Shell writes are detected heuristically, so keep independent CI checks for important changes.

## Host delivery policy

Slack, Discord, and `raven serve` serialize inbound with `singleFlight` (`turnPolicy: queue`). They do not abort a live turn. The TUI queues composer input while busy; `/steer` aborts the live turn. Permission answers never steer.

## raven serve bind and token

`raven serve` exits 1 without `GATEWAY_SECRET` / `RAVEN_SERVE_SECRET`.
`--listen` must be loopback (`127.0.0.1`, `localhost`, `::1`).
`POST /v1/turn` requires `Authorization: Bearer <secret>` (`timingSafeEqual`).
It stays dontAsk, one-shot JSON. `?version=`, `?after=`, and `?continuationToken=` on `/v1/turn` are ignored.
The response is `{ text, end, sessionId, notice? }`; `notice` holds warnings, such as an untrusted project.

Session routes use an engine that does **not** force `dontAsk`. All require the same Bearer token:

- `GET /v1/session/:id` — reconnect snapshot `{ id, title?, job?, jobAutoCommit, pendingAsks, lastSeq, permissionMode, live, lastEnd?, jobError?, queued, version: 1, continuationToken }`. 404 if unknown (does not create). `live` is true while a turn is in process. `jobAutoCommit` is always a boolean (`true` only when enabled). `queued` is the pending followup text or `null`. `lastEnd` / `jobError` appear when set on the session. `version` is the serve-wire protocol (`1`). `continuationToken` is an opaque tip handle for the same cursor as `lastSeq` (`base64url({ v:1, s, q })`, including `lastSeq === 0`). `?version=` fail-closes unknown/malformed values (400 `invalid version` / `unsupported stream version`) after Bearer and before session load. `?after=` / `?continuationToken=` on the snapshot are ignored (not 400).
- `GET /v1/session/:id/stream` — NDJSON `{ version: 1, seq } & StreamEvent`. Omit `after` and `continuationToken` for a live tail. `?after=<seq>` replays `seq > after` then tails. `after=0` replays from the start. `?continuationToken=` is the host-facing alias for the same cursor (`after=q`). Both resume keys on one request → 400 `resume conflict`. `?version=` uses the same fail-closed parser as the snapshot. Parse order: Bearer (401) → version / after / token (400) → session load (404). Closing the stream is detach, not cancel. There is no second event log; `payload_json` does not store `version`.
- `POST /v1/session/:id/submit` — `{ text }` → `submitMessage` with `turnPolicy: queue` (202 accepted). Parked leftover-ask + submit text persist-then-drops `IGNORED_TEXT` then continues (quiet; not a `pending permission ask` no-op). Live turn still blocks. Missing sessions are created with `default` permission mode (not `dontAsk`). Spec: [`superpowers/specs/2026-09-21-dismiss-on-message.md`](superpowers/specs/2026-09-21-dismiss-on-message.md).
- `POST /v1/session/:id/cancel` — optional `{ turnId }` from `round_start`. Stale `turnId` while the parent is live → **200** `{ ok: true, status: 'no_active_turn' }` (reconnect guard; no walk). Live parent (`turnId` omitted or matching) → `abort('cancel')`, **202** `{ ok: true }` without joining `whenTreeStop`. Live cancel is tree-stop of descendants; this session’s leftover-asks abort-pair in the cancelled epilogue. Idle parent with this-session leftover-asks and/or descendant leftover-asks / in-process descendant live turns is **200** `{ ok: true }` after `whenTreeStop()`. Idle parent with no work is **200** `{ ok: true, status: 'no_active_turn' }`. `abort('interrupt')` abort-pairs this session only (not tree-stop). The stream emits `cancelled, ask still pending` only if an owned unpaired row remains after cancel I2 + tree-stop (not on aborted). Cancel is not failure — the session accepts the next `submit`. Spec: [`superpowers/specs/2026-09-20-leftover-ask-abort-pair.md`](superpowers/specs/2026-09-20-leftover-ask-abort-pair.md).
- `POST /v1/session/:id/compact` — `engine.compactNow()`
- `POST /v1/session/:id/clear` — no required body (empty OK; invalid JSON → 400 `{ error: 'invalid json' }`; parsed JSON ignored). Awaits `engine.clearKeepId()` (not 202). **200** `{ ok: true, notice: 'session cleared' }` or **200** `{ ok: false, notice }` with the engine string (`clear persist failed`, `pending permission ask`, `session closed`). Unknown session 404 (does not create). Same Bearer as other session routes. Spec: [`superpowers/specs/2026-09-20-http-post-clear.md`](superpowers/specs/2026-09-20-http-post-clear.md).
- `POST /v1/session/:id/resolve` — `{ callId, allow: boolean }` or `{ callId, answer }` (`answer` may be `'allow'|'deny'|'allow_always'|'ignored'`) → live waiter or `applyAskAnswer`; disagreeing fields 400; 200 `{ status }` or 404 if unmatched. Crash-resolve `'ignored'` pairs `IGNORED_TEXT` only (no model turn). Spec: [`superpowers/specs/2026-09-21-ignored-dismiss.md`](superpowers/specs/2026-09-21-ignored-dismiss.md). Dismiss-on-message of parked leftover-asks is a **new user message** through `POST …/submit`, not resolve. Spec: [`superpowers/specs/2026-09-21-dismiss-on-message.md`](superpowers/specs/2026-09-21-dismiss-on-message.md).
- `POST /v1/session/:id/pr` — optional `{ title, body }` → draft PR from the session shadow (default off; never a model turn). 200 `{ ok, notice, snapshot? }`. Missing job or dirty tree is a notice, not 5xx.
- `POST /v1/session/:id/followup` — `{ text }` → one-slot `setFollowup` (persist-then-assign); 200 `{ ok: true, queued }` or 400 if text is missing/empty. `DELETE …/followup` clears the same way; 200 `{ ok: true, queued: null }`. Does not call `submitMessage`. After a real persisted `lastEnd`, serve may auto-run the slot in-process (`runFollowupAfterSubmit`); owned leftover-asks skip. Not `/queue`, not `SuggestFollowups`.
- `POST /v1/session/:id/edit` — `{ text }` → `rewindLast()` then `submitMessage`. Empty text → 400. Rewind refuse → 200 `{ ok: false, notice, droppedText? }`. Success → **202** `{ accepted, sessionId, notice, droppedText? }` (`notice` names skipped files and the ref that holds saved changes) then fire-and-forget submit (same follow-up epilogue as `/submit`). Last user turn only. Job rewind writes `pendingResetSha` after compact and before `git reset --hard`; the first later `submitMessage` / `rewindLast` / host `/diff` finishes a mid-crash reset. While that reset fails, `submitMessage` runs no turn and does not store the prompt: the stream shows a `status` event with `level: "warning"`, `/v1/turn` returns `end.reason` `rewind_pending` with the same text in `notice`, `exec` prints it to stderr and exits 1, and ACP and chat hosts show it as message text. Fix the cause and send the prompt again. `createSessionEngine` stays sync. GET snapshot does not reset.
- `GET /v1/session/:id/diff` — finishes a pending job rewind reset first (`maybeFinishRewindReset`), then read-only job range: `baseCommitSha...HEAD` ∪ dirty via `jobDiff`. 200 `JobDiff` (`ok: true`, files with `create|update|delete|rename`) or `{ ok: false, notice }` (no job / git fail). Not a model turn.

Crash-resolve: after process death, `POST …/resolve` → `applyAskAnswer` **pairs only** (writes the tool result row). It does not resume the model. The client must `POST …/submit` to continue. Live `/resolve` that hits an in-process waiter still unblocks that turn.

Webhooks verify `X-Raven-Signature` over the raw body.
Slack uses Socket Mode (app token); there is no Slack signing-secret HMAC.
Discord identity is Gateway `author.id` plus the pairing ledger.
Never trust a JSON `userId` / `principalId` the body claims.
