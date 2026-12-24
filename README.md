# RavenClaw

v0.1.33. RavenClaw is a Bun/TypeScript coding agent. It reads and edits a workspace, runs a shell, and resumes after crash. It works with API keys, an eligible ChatGPT plan, and local model servers. No RavenClaw backend is required.

Licensed under Apache-2.0.

## Requirements

- [Bun](https://bun.sh) 1.x
- An `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `ORCAROUTER_API_KEY`, an eligible ChatGPT plan, or a local model server ([Ollama](https://ollama.com) / [vLLM](https://docs.vllm.ai))

## Install

```bash
npm i -g @ravenclaw/cli
raven --help
```

Requires [Bun](https://bun.sh) 1.x on `PATH`. From source:

```bash
git clone https://github.com/YeonwooSung/RavenClaw.git
cd RavenClaw
bun install
```

## Configure

### ChatGPT plan

```bash
raven auth login chatgpt
raven auth models chatgpt
raven smoke --provider chatgpt_plan
raven --provider chatgpt_plan
```

Approve plan usage in the browser. RavenClaw uses the first model listed for the connected account by default. Use `--model <slug>` to pick another, or put `provider: chatgpt_plan` in `config.yaml`. Use `raven auth status chatgpt` to see the connection and the usage settings link, and `raven auth logout chatgpt` to disconnect.

This preview integration supports one local connection, the TUI, and `raven exec`. It uses RavenClaw's own prompts and tools with the OpenAI Responses API. On Unix, the credentials file under `$RAVENCLAW_HOME/chatgpt/` is owner-only. [OpenAI ChatGPT plan integration](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt)

### API keys and local servers

Default home is `~/.ravenclaw/`. Secrets go in `~/.ravenclaw/.env` (mode `0600`):

```bash
mkdir -p ~/.ravenclaw
cat > ~/.ravenclaw/.env <<'EOF'
ANTHROPIC_API_KEY=sk-ant-...
# or:
# OPENAI_API_KEY=sk-...
# OPENAI_BASE_URL=https://api.openai.com/v1
# ORCAROUTER_API_KEY=sk-orca-...   # optional gateway; keeps every other provider
# ORCAROUTER_BASE_URL=https://api.orcarouter.ai/v1
# BRAVE_API_KEY=...          # optional WebSearch
# SERPER_API_KEY=...         # optional WebSearch
EOF
chmod 600 ~/.ravenclaw/.env
```

Optional `~/.ravenclaw/config.yaml`:

```yaml
model: claude-sonnet-5       # official API id; omit to use the provider default
provider: anthropic          # anthropic | openai_compat | ollama | vllm | orcarouter | chatgpt_plan
permissionMode: default      # default | acceptEdits | plan | dontAsk
instructionFiles: both     # claude | agents-fallback | both
maxRounds: 80
terminal:
  backend: local             # local | docker
  image: bash:5              # required when backend is docker
ads:
  feedUrl: ""                # empty ⇒ no ad network; house floor only if included
included:
  enabled: false             # stay BYOK until a real gateway exists
  gatewayUrl: ""
  sessionCapPerDay: 4
mcp:
  servers:
    - name: filesystem
      command: npx
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."]
    # - name: remote
    #   type: http                 # http | sse | stdio (default)
    #   url: https://example/mcp
```

A server that fails to spawn or list tools is skipped; RavenClaw still boots. Built-in tool names win if an MCP tool collides.

Optional memory files (context snapshot, 8k/file, 16k total): `~/.ravenclaw/USER.md`, `~/.ravenclaw/MEMORY.md`, and the same names under the project root or `.ravenclaw/`.

Resolution: `--provider` / `--model` flags beat `config.yaml`, which beats env for the *choice* of provider. Env still supplies the secret (except Ollama/vLLM, which do not need a cloud key). `ORCAROUTER_API_KEY` is chosen only when no earlier provider key is set. Requests to `api.orcarouter.ai` send `HTTP-Referer: https://github.com/YeonwooSung/RavenClaw` and `X-Title: RavenClaw`. A custom `ORCAROUTER_BASE_URL` does not get those headers.

## Models

`--model` and `config.yaml` `model:` are sent **as-is** to the provider. RavenClaw does not rewrite or pin them to a remote catalog.

When `model:` is omitted, RavenClaw selects the provider default:

| Provider | Default API id | Strong | Fast |
|---|---|---|---|
| `anthropic` | `claude-sonnet-5` | `claude-opus-5` | `claude-haiku-4-5` |
| `openai_compat` | `gpt-5.6-terra` | `gpt-6-astra` | `gpt-5.6-luna` |
| `ollama` | `llama3.2` | — | — |
| `vllm` | `local-model` | — | — |
| `orcarouter` | `orcarouter/auto` | — | — |
| `chatgpt_plan` | First visible model from the connected account | — | — |

Roles (`default` / `strong` / `fast`) exist only in code (`defaultModelId` in `packages/core/src/cost/models.ts`). They are not `config.yaml` keys. Put the official API id in config:

```yaml
provider: openai_compat
model: gpt-5.6-terra
```

```bash
raven --provider anthropic --model claude-opus-5
```

Built-in price / context / thinking rows (plus a few extras):

| API id | Family | Context | Thinking |
|---|---|---|---|
| `claude-sonnet-5` | Anthropic | 1M | yes |
| `claude-opus-5` | Anthropic | 1M | yes |
| `claude-fable-5-1` | Anthropic | 1M | yes |
| `claude-haiku-4-5` | Anthropic | 200k | yes |
| `gpt-5.6-terra` | OpenAI | 1.05M | no |
| `gpt-5.6-sol` (`gpt-5.6`) | OpenAI | 1.05M | no |
| `gpt-6-astra` | OpenAI | 1.05M | no |
| `gpt-5.6-luna` | OpenAI | 1.05M | no |

An unknown id still runs. It gets a conservative 32k window, $0 cost, and no thinking. You can override window and prices without a code change:

```yaml
model: claude-sonnet-6
contextWindow: 1000000
prices:
  claude-sonnet-6:
    input: 3.0
    output: 15.0
```

Vendor-prefixed and dated aliases (`anthropic/claude-sonnet-5`, `openai/gpt-5.6-terra`, `claude-haiku-4-5-20251001`) resolve to the same profile. `/model <id>` updates the session string **and** reloads the profile (window, thinking, prices) for the next turn. The live in-flight `queryLoop` is not mutated.

Sources: [Claude models](https://docs.anthropic.com/en/docs/about-claude/models/overview), [OpenAI models](https://developers.openai.com/api/docs/models). To bump defaults after a new generation, see [CONTRIBUTING.md](CONTRIBUTING.md#updating-the-model-catalog).

## Local LLMs (Ollama / vLLM)

Both use the OpenAI Chat Completions API. No cloud key is required.

**Ollama** (default `http://127.0.0.1:11434/v1`, model `llama3.2`):

```bash
ollama pull llama3.2
bun run raven setup          # choose 3) Ollama
bun run raven --provider ollama --model llama3.2
```

**vLLM** (default `http://127.0.0.1:8000/v1`):

```bash
echo 'VLLM_BASE_URL=http://127.0.0.1:8000/v1' >> ~/.ravenclaw/.env
bun run raven --provider vllm --model Qwen/Qwen2.5-Coder-7B-Instruct
```

## Run

```bash
bun run raven                          # Ink TUI (default)
bun run raven --tui opentui
bun run raven exec "list TypeScript files"
bun run raven exec --json "summarize README.md"
bun run raven exec --dont-ask --tools-preset ci "run bun test"
bun run raven acp                      # editor JSON-RPC, editor ask; optional --dont-ask
```

`exec` is `dontAsk`, not bypass: in-tree Edit/Write/ApplyPatch proceed; leftover Bash is denied unless `.ravenclaw/permissions.json` allows it and the project is trusted. See [Project trust](#project-trust) and [docs/headless.md](docs/headless.md).

`bun run raven` or `bun run raven setup` writes `~/.ravenclaw/.env` when no key is configured. `exec` and `acp` print a hint instead of prompting.

After setup, `bun run smoke` does one live text-only turn and expects `pong`. CI does not run this.

### CLI commands

| Command | Key? | What it does |
|---|---|---|
| `(default)` | yes | Interactive TUI |
| `exec <prompt>` | yes | One-shot; forces `dontAsk` |
| `acp` | yes | Agent Client Protocol on stdin/stdout |
| `setup` | no | Write `~/.ravenclaw/.env` |
| `smoke` | yes | Live ping; expects `pong` |
| `sessions` | no | List recent sessions for this directory |
| `show <id>` | no | Print transcript |
| `rm <id>` | no | Delete a session and child Agent sessions |
| `resume [id]` | list no / open yes | List or open a session |
| `search [--all] <q>` | no | FTS5 search (this directory, or all) |
| `export <id>` | no | Markdown transcript |
| `title <id> <name>` | no | Set session title |
| `trust [--revoke\|--list]` | no | Let this project's hooks, allow rules, plugins and language servers run |
| `doctor` | no | Home, `.env`, config, local LLM reachability (secrets redacted) |
| `play` | no | Serve a web game on `127.0.0.1` and open the OS browser |
| `config` | no | Resolved settings, secrets redacted |
| `init` | no | Write `AGENTS.md` if missing |
| `completions bash\|zsh` | no | Shell completion script |
| `mcp [list\|tools]` | no | List MCP servers, or spawn and list tool names |
| `skills [new\|rm <name>]` | no | List / create / delete skills (`--project` = cwd) |
| `cron list\|add\|rm\|on\|off` | no | Local scheduled jobs |
| `cron tick\|watch` | if a job fires | Run due jobs once, or poll |
| `serve` | yes | Loopback HTTP turn + HMAC webhook (`dontAsk`) |
| `slack` | yes | Slack Socket Mode bot (allowlist; no public URL) |
| `discord` | yes | Discord Gateway bot (allowlist + DM pairing) |
| `pairing` | no | List / approve / revoke Discord DM pairing |

Prefix session ids are ok.

### Flags

| Flag | Meaning |
|---|---|
| `--provider` | `anthropic` \| `openai_compat` \| `ollama` \| `vllm` \| `orcarouter` |
| `--model <id>` | Official API model id (see [Models](#models)) |
| `--tui ink\|opentui` | TUI host (default Ink) |
| `--dont-ask` | Leftover asks become denials (except in-tree Edit/Write/ApplyPatch and read-only tools; Fetch and AskUser stay denied) |
| `--trust-project` | Trust the project of the working directory for this run ([Project trust](#project-trust)) |
| `--json` | `exec` only: StreamEvents as JSONL |
| `--fallback-model <id>` | On a retryable stream failure, switch to this model |
| `--allowed-tools a,b` | Restrict the tool pool (plan tools stay) |
| `--tools-preset read\|write\|ci` | Fill `--allowed-tools` when unset (`ci` still needs a Bash project rule) |
| `--worktree [name]` | Start in a detached git worktree under `.ravenclaw/worktrees` |
| `--json-schema <json>` | Require a `StructuredOutput` call matching this object schema. A missing root `type` is set to `object`; another type is an error |
| `--agent <id>` | Start with that catalog or disk agent's tools |
| `--add-dir <path>` | Extra permission root (repeatable) |
| `--cwd <dir>` | Working directory |
| `--effort <level>` | Thinking-effort hint in the system prompt |
| `--bare` | Skip file hooks, lifecycle hooks, and MEMORY/USER load |
| `--verify-on-stop` | Require a successful check after edits in interactive, exec and cron sessions (default) |
| `--no-verify-on-stop` | Disable the completion check for this session or when adding a cron job |
| `--listen host:port` | `raven serve` bind (loopback only, default `127.0.0.1:8787`) |

```bash
# bash
eval "$(bun run raven completions bash)"
# zsh
eval "$(bun run raven completions zsh)"
```

## TUI

Ink is the default. OpenTUI is `--tui opentui`.
When you exit, Raven prints the `raven resume <session-id>` command for the
session you had open.
On an interactive ANSI terminal, Ink uses the alternate screen and repaints
changed rows.

With Bun 1.3.11 or newer, assistant Markdown renders as styled headings, lists,
links, tables, and code blocks. Tool output appears beneath the tool name and
status. Bash shows a short live preview in the conversation and its active
output in `/logs`.

Use `/theme` to choose a syntax highlighting theme for fenced code. Ink opens a
picker, and both TUIs accept `/theme dark`, `/theme light`, and `/theme off`.
Raven remembers your choice across sessions.

In Ink, type `/` to browse commands. Use ↑↓ to select, Tab to complete, and
Enter to submit. Use Ctrl+J to insert a newline, ←→ to move the cursor, and
Ctrl+A / Ctrl+E to jump to the start or end of a line.

- ↑↓ moves between input lines and browses prompt history at the edges. Down
  past the newest entry restores the draft.
- Ctrl+R searches prompt history. Enter recalls the match into the composer,
  and Escape returns to the draft.
- Scroll the mouse wheel over the conversation to read earlier messages. Page Up /
  Page Down scroll the transcript or the active panel. Scroll to the bottom or
  press Ctrl+L to follow live output again.
- Ctrl+F searches the current transcript. ↑↓ moves between matches, Enter
  advances, and Escape returns to the draft at the last match.
- Shift+↑↓ selects a transcript row. Ctrl+O expands or collapses a compact
  tool result.

- Shift+Tab cycles `default → acceptEdits → plan → default`.
- Escape aborts the current turn.
- `!cmd` or `/bash cmd` runs a local shell without the model.
- `@path` / `@agent` expands file contents or names a specialist.
- Empty submit pastes a clipboard image on macOS (PNG).
- Mid-turn text is queued for the next turn (`/queue`). `/steer <text>` injects into the live turn.

`/diff`, `/logs`, and `/terminal` open alongside the transcript in terminals
at least 96 columns wide. On narrower screens the panel takes the full content
width. Ctrl+G switches keyboard focus. In `/logs`, use ←→ to select a Bash call
or background task. The selected log follows new output until you page up.

`/terminal` opens an interactive shell in the session directory. It requires
Bun 1.3.14 or newer.
Use Shift+Page Up or Shift+Page Down for terminal scrollback. With the terminal
focused, Ctrl+C goes to the shell. To hide the pane, return to the composer with
Ctrl+G and press Escape or run `/terminal` again. Use `/terminal close` to end
the shell.

### Slash commands

| Command | Summary |
|---|---|
| `/help` | This list |
| `/resume [id]` | Restore a session; next message is a new turn (tools are not re-run) |
| `/clear` `/new` | Wipe this session conversation; keep the id |
| `/compact` | Compact the conversation |
| `/cost` | Token and USD estimate |
| `/search [ --all] <q>` | FTS5 search |
| `/mode [mode]` | In Ink, use ↑↓ and Enter to choose a mode, or pass `default`, `acceptEdits`, `plan`, or `dontAsk` directly |
| `/model [id]` | Show or set model for the next turn (reloads window, prices, thinking) |
| `/title <name>` | Session title |
| `/learn` | Ask the model to write a skill from this session |
| `/review` | Append a read-only review to `.ravenclaw/MEMORY.md` |
| `/interview` | Ask clarifying questions (`AskUser`) before coding |
| `/crew [<preset> <goal>]` | List presets, or start one frozen crew turn |
| `/undo` | Restore files from the last closed edit checkpoint |
| `/rewind` | Job: persist compact then checkpoint `git reset --hard` + re-project todos; no-job: undo files, drop last user turn, restore `session.todos` / `todo.json` |
| `/branch [n]` | List the current leaf path, or move the leaf to a numbered message |
| `/job [name]` | Enter a named `raven/*` job worktree; `/job commit on\|off` flips opt-in turn-end commit |
| `/pr [title]` | Open or update a draft PR from the session shadow (default off) |
| `/diff` | Uncommitted + staged git diff |
| `/steer <text>` | Inject into the live turn |
| `/queue [edit n [text]\|drop n\|clear]` | List queued messages. In Ink, `/queue edit n` opens message `n` in the composer. Enter saves and Esc cancels. |
| `/loop <n> <prompt>` | Repeat a prompt n times (max 20). `/loop` status, `/loop stop` |
| `/tasks [kill <id>]` | Background Bash / Agent tasks |
| `/cron [add\|rm\|on\|off]` | Local scheduled jobs |
| `/add-dir <path>` | Notice only — does not add a root; use the `AddDir` tool or `--add-dir` |
| `/effort [low\|medium\|high\|max]` | Notice only — does not persist; pass `--effort` at start |
| `/team-onboarding` `/onboard` | Walk a new teammate through this workspace |
| `/agents` | Built-in and disk agents |
| `/hooks` | Lifecycle event names |
| `/skills [show\|disable\|enable <name>]` | List, show, or disable skills |
| `/skill:<name>` | Load that skill |
| `/mcp` | Configured MCP servers |
| `/reload` | Rebuild system parts (skills, memory) |
| `/permissions` | Extra rule files |
| `/config` | Resolved config; `/config instructions` sets CLAUDE.md / AGENTS.md mode |
| `/context` | Compact generation and message count |
| `/copy` | Copy the conversation as markdown |
| `/bash <cmd>` | Local shell (also `!cmd`) |
| `/stop` `/cancel` | Abort the current turn (tree-stop of descendants; see [`2026-09-18-parent-tree-stop.md`](docs/superpowers/specs/2026-09-18-parent-tree-stop.md)) |
| `/quit` | Exit |

## Tools

The root session can call:

| Tool | Notes |
|---|---|
| `Read` `Grep` `Glob` `ListDir` `ReadSubtree` | Read. `.ipynb` is shown as cells |
| `Edit` `Write` `ApplyPatch` `NotebookEdit` | Write. `Edit` tolerates CRLF and indent. In-tree ApplyPatch is promoted under `acceptEdits`/`dontAsk`; NotebookEdit leftover-asks |
| `Bash` | Shell. `run_in_background` + `TaskOutput` / `TaskStop` |
| `Skill` | Load a skill body or a file under that skill dir |
| `Fetch` | HTTP GET with SSRF guards |
| `WebSearch` | BYOK Brave or Serper (`BRAVE_API_KEY` / `SERPER_API_KEY`) |
| `TodoWrite` | Session checklist |
| `TaskCreate` `TaskGet` `TaskUpdate` `TaskList` | Durable `.ravenclaw/tasks.json` |
| `AskUser` | Multiple-choice questions (TUI host) |
| `SuggestFollowups` | Follow-up prompts |
| `SetOutput` | Structured child output |
| `StructuredOutput` | Only when `--json-schema` is set; required before complete |
| `ToolSearch` | Search the tool pool |
| `Sleep` | Abortable wait (≤60s) |
| `ThinkDeeply` | Log a thought, no files |
| `AddDir` | Extra permission root for this session |
| `LSP` | hover/definition/references/implementation/typeDefinition/diagnostic if `.ravenclaw/lsp.json` exists and the project is trusted |
| `EnterWorktree` `ExitWorktree` | Session git worktree (cwd persists) |
| `CronCreate` `CronList` `CronDelete` `CronSetEnabled` | Local cron (root only) |
| `Agent` | Nested agent. `agents[]` parallel; `run_in_background`; `isolation: worktree` |
| `EnterPlanMode` `ExitPlanMode` | Plan file `.ravenclaw/plan.md` |
| `ListMcpResources` `ReadMcpResource` | When MCP is configured |

`safetyCheck` denies writes under `.git/`, credential-like names, and shell rc for `Edit` / `Write` / `ApplyPatch`. Hard-deny: `~/.ssh/id_*`, `$RAVENCLAW_HOME/state.db`, `/etc/shadow`. `.env` writes still ask. Writes to `.ravenclaw/permissions.json`, `hooks.json`, `lsp.json`, `plugins/` and `agents/`, and to the same names plus `config.yaml`, `.env`, `trusted-projects.json` and `project-permissions.json` in `$RAVENCLAW_HOME`, ask every time and are denied under `dontAsk`; allow rules and hooks cannot approve them.

## Agents

Spawnable from the root `Agent` tool:

| Id | Role |
|---|---|
| `general` | Default nested worker |
| `file-finder` | Locate files |
| `command-runner` | One shell command |
| `reviewer` | Same-model, no tools, parent history |
| `researcher-web` | `WebSearch` + `Fetch` (at least 3 pages) |

Disk agents: `<project>/.ravenclaw/agents/*.md` (or `~/.ravenclaw/agents`). `--agent <id>` starts the session as that definition.

## Skills

Load order (later wins): **builtin → user → project**.

| Source | Path |
|---|---|
| Builtin | shipped with `@ravenclaw/core` |
| User | `~/.ravenclaw/skills/<name>/SKILL.md` |
| Project | `<cwd>/.ravenclaw/skills/<name>/SKILL.md` |

Frontmatter: `name`, `description`, `allowed-tools` (intersects the live pool for the rest of the turn). Disabled names live in `~/.ravenclaw/skills-disabled.json`.

Twelve builtins. `gamedev` is a vendored Apache-2.0 pack (74 catalog skills behind one router). `cursor-pack` is a vendored MIT pack (workflows, principles, MCP map) behind one router, not a marketplace. `game-design` is original prose for a one-page design before code. `team-design` is original prose for designing project agents and skills. The other eight remain original RavenClaw prose. The official Anthropic 19-skill set is still not copied.

| Name | Use |
|---|---|
| `review` | Read-only review of recent edits |
| `test` | Smallest tests that cover the change |
| `commit` | Conventional commit from the diff (no push) |
| `debug` | Reproduce, hypothesize, then a minimal fix |
| `tdd` | Red-green-refactor |
| `plan` | Write a plan before editing |
| `frontend-design` | Pick one aesthetic before building or reshaping UI |
| `mcp-builder` | Write a local MCP server this CLI can load (`raven mcp tools` to verify) |
| `gamedev` | Game-dev router for the vendored Apache-2.0 pack (74 catalog skills behind this one skill) |
| `game-design` | One-page game design before code: loop, pillars, scope |
| `team-design` | Design project agents and skills under .ravenclaw/. |
| `cursor-pack` | Vendored MIT pack: workflows, principles, and an MCP map behind one router |

```bash
bun run raven skills
bun run raven skills new my-flow --project
/skills show review
/skills disable review
/skill:tdd
```

`/learn` asks the model to write a new skill from this session.

## Local gateway (`raven serve`)

Long-lived **loopback** host. Same `queryLoop` as `exec`. Requires `GATEWAY_SECRET` or `RAVEN_SERVE_SECRET`.

```bash
export GATEWAY_SECRET=dev-secret
bun run raven serve --listen 127.0.0.1:8787
# POST /v1/turn  Authorization: Bearer dev-secret
#   { "text": "list files", "sessionKey": "cli:dm:local" }
# POST /webhooks/<route>  X-Raven-Signature: t=<unix>,v1=<hmac-sha256 of t.body>
#   each delivery is a new session; tools are Read/Grep/Glob/Fetch/WebSearch only
```

Non-loopback binds are rejected. Chat hosts that reuse the same loop (not `raven serve`) are `raven slack` (Socket Mode, allowlist) and `raven discord` (Gateway, allowlist + DM pairing via `raven pairing`).

## Loop

`/loop <n> <prompt>` runs the same prompt up to 20 times. Each turn is tagged `[loop i/n]`. After a turn finishes, the next iteration starts (after any `/queue` items). `/loop` prints status. `/loop stop` cancels remaining iterations.

## Verification

Verification is enabled by default. After detected edits, RavenClaw asks the model to run a check against the latest changes. The existing permission rules still apply. For headless use, allow the specific project check and include Bash in the tool pool. If no check succeeds, `exec` exits nonzero with `verification_failed` or `completed_unverified` and `--json` includes the reason in the final `round_end` event. Failed cron jobs retain the reason and `cron tick` exits nonzero. With `--no-verify-on-stop`, completion can succeed without verification.

The check uses command names and exit status. A successful check cannot establish full test coverage or the contents of a project script. Complex shell commands, quoted arguments, redirects and pipes can go unrecognized. Prefer a direct invocation such as `bun run test` or `python -m pytest`.

## Cron

Jobs live in `~/.ravenclaw/cron/jobs.json`. Schedules are 5-field UTC cron or `every <duration>` (min 15s). A fire opens a new `dontAsk` session in the job's directory, which needs `raven trust` for its project rules and hooks (same pairing as `raven exec`: headless stays BYOK when the gateway sets `placementRequired`).

```bash
bun run raven cron add every 30m "run the unit tests"
bun run raven cron list
bun run raven cron on <id>
bun run raven cron tick          # one pass
bun run raven cron watch         # poll
```

The Ink/OpenTUI ticker also fires due jobs every 15s. Claim-before-execute; overlapping runs of the same id are skipped.

## Project trust

`.ravenclaw/hooks.json`, `lsp.json`, `plugins/` and the `allow` rules of `permissions.json` can run code or skip a question, so RavenClaw ignores them in a project you have not trusted and says so when the session starts. `deny` rules, `AGENTS.md`, skills and agents always load. If the repository has unusual git settings, RavenClaw also leaves its git state and worktrees alone until you trust it. Sessions that are open keep their decision: restart `raven` or use `/resume <id>` after `raven trust` (`/new` is not enough), and restart `raven serve` and bots.

```bash
raven trust            # trust the project in this directory, including later changes to these files
raven trust --list
raven trust --revoke
raven --trust-project  # this run only
```

Details and limits: [SECURITY.md](SECURITY.md#project-trust).

## Permissions

| Mode | Behavior |
|---|---|
| `default` | Ask before leftover-ask tools |
| `acceptEdits` | In-tree Edit/Write/ApplyPatch proceed |
| `plan` | Mutating tools denied; write `.ravenclaw/plan.md` |
| `dontAsk` | In-tree Edit/Write/ApplyPatch and eligible read-only tools proceed. The local TUI also allows supported external file operations. Switching to this mode dismisses open prompts. |

On the local backend, `Read`, `Write`, `Edit`, `ApplyPatch`, and `NotebookEdit`
resolve external file paths. In interactive approval modes they show the resolved
paths and request one-time approval. Local TUI `dontAsk` grants access for each
eligible file operation automatically. Reads before edits, explicit deny rules,
protected paths, and Docker workspace boundaries still apply. External changes
are excluded from Raven's file-history undo. Headless `dontAsk` denies external
file access.

There is no `bypass` mode. Headless `raven exec` uses `dontAsk` plus optional `--tools-preset` / project `.ravenclaw/permissions.json` — see [docs/headless.md](docs/headless.md). File hooks: `~/.ravenclaw/hooks.json` and, in a trusted project, `<cwd>/.ravenclaw/hooks.json`. `pre_tool` / `PreToolUse` can allow or deny. Lifecycle events: `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `SessionStart`, `SessionEnd`, `Stop`. `--bare` skips them.

## MCP

stdio, streamable HTTP, and SSE. Resources: `ListMcpResources` / `ReadMcpResource`. Optional headers on HTTP servers. No company OAuth broker; a future PKCE loopback is not required for stdio.

## Sessions

SQLite WAL at `$RAVENCLAW_HOME/state.db`. **One live writer per session id.**

Embed without Ink:

```ts
import { createRavenSession } from '@ravenclaw/sdk'
const session = await createRavenSession({ cwd: process.cwd(), store: 'memory', provider })
```

The SDK ignores the project's hooks and `allow` rules unless you pass `trustProject: true`. It does not read the `raven trust` list.

Local plugins: `~/.ravenclaw/plugins/<name>/plugin.json` and, in a trusted project, `.ravenclaw/plugins` (they ask before running).

This process is the same OS user as you. There is no network sandbox.

## Included gateway (optional)

If `included.gatewayUrl` is a real URL and `GET /v1/entitlement` admits the session, the CLI uses the included-model gateway and `funding: included` (ads may mount). A denied probe falls back to BYOK. Interactive surfaces only: `raven exec`, `raven smoke`, and `raven acp` stay BYOK when the gateway sets `placementRequired`. Resume of an already-included session still uses the gateway. Prompts and messages may be used to choose first-party ads for included-model sessions. Repository contents are not sent to the ad feed. BYOK sessions do not contact the ad feed. An empty ad feed URL never opens a socket.

## Packages

- `@ravenclaw/core` — query loop, tools, permissions, sessions, Provider port, MCP, specialists, skills
- `@ravenclaw/providers` — OpenAI-compatible, Anthropic, optional included-model gateway
- `@ravenclaw/ads` — first-party ad layout, house floor, entitlement probe (included sessions only)
- `@ravenclaw/cli` — `raven` Ink TUI (default)
- `@ravenclaw/tui-opentui` — StreamEvent view-swap seam
- `@ravenclaw/acp` — Agent Client Protocol JSON-RPC adapter
- `@ravenclaw/sdk` — `createRavenSession` (no Ink, ads, or CLI)

## Docs

- [Architecture](ARCHITECTURE.md) ([한국어](ARCHITECTURE.ko.md))
- [Slash commands](SLASH_COMMANDS.md) ([한국어](SLASH_COMMANDS.ko.md))
- [Headless / `raven exec` permissions](docs/headless.md)
- [GitHub Action (`raven-exec`)](.github/actions/raven-exec/README.md)
- [System design](docs/superpowers/specs/2026-09-08-ravenclaw-coding-agent-design.md)
- [Cron / scheduler](docs/superpowers/specs/2026-09-12-ravenclaw-cron-scheduler-design.md)
- Prior art notes: [Hermes](docs/research/hermes-agent-analysis.md), [Freebuff](docs/research/freebuff-analysis.md), [Claude Code loop](docs/research/claude-code-analysis.md), [eve](docs/research/eve-analysis.md) ([한국어](docs/research/eve-analysis.ko.md)), [y0](docs/research/y0-analysis.md) ([한국어](docs/research/y0-analysis.ko.md))
- Session-as-job horizon (named shadow, checkpoint rewind, reconnectable serve, optional `/pr`; **implemented** at `ea56edd`, closeout `0ef1554`): [2026-09-16-session-as-job-roadmap.md](docs/superpowers/specs/2026-09-16-session-as-job-roadmap.md)
- Job-host state (snapshot end-reason, one-slot follow-up, edit-resubmit, job diff; **implemented** at `6e56764`): [2026-09-17-job-host-state-roadmap.md](docs/superpowers/specs/2026-09-17-job-host-state-roadmap.md)
- Rewind persist-before-reset / `todo.json` projection (**implemented** at `048deff`): [2026-09-18-rewind-persist-and-todo-projection.md](docs/superpowers/specs/2026-09-18-rewind-persist-and-todo-projection.md)
- Cancel abort-pair / reset-on-resume / `writeFollowup` persist-first (**implemented** at `5eefdde`): [2026-09-18-cancel-reset-followup.md](docs/superpowers/specs/2026-09-18-cancel-reset-followup.md)
- No-job todo revert (**implemented** at `be5a4a7`): [2026-09-18-no-job-todo-revert.md](docs/superpowers/specs/2026-09-18-no-job-todo-revert.md)
- Stream version / `continuationToken` (**implemented** at `c9c4871`): [2026-09-18-stream-version-token.md](docs/superpowers/specs/2026-09-18-stream-version-token.md)
- Keep-id `/clear` (**implemented** at `edeb611`): [2026-09-18-keep-id-clear.md](docs/superpowers/specs/2026-09-18-keep-id-clear.md)
- Parent tree-stop (**implemented** at `9901d0e`): [2026-09-18-parent-tree-stop.md](docs/superpowers/specs/2026-09-18-parent-tree-stop.md)
- Previous horizon (durable HITL, sandbox port, session HTTP; implemented): [2026-09-15-eve-inspired-roadmap.md](docs/superpowers/specs/2026-09-15-eve-inspired-roadmap.md)

## Develop

```bash
bun run test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for layout, how to add a CLI command, and how to cut a release. See [SECURITY.md](SECURITY.md) to report a vulnerability without pasting keys.
