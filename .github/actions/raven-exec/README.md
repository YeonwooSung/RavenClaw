# raven-exec

Composite GitHub Action for one-shot `raven exec` in CI.

It runs:

```bash
raven exec --json --dont-ask --tools-preset ci --trust-project --cwd <working-directory> "<prompt>"
```

`dontAsk` is **not** `bypass`. `--tools-preset ci` only puts Bash in the tool pool. Leftover Bash (`bun test`, `curl | sh`, …) is denied unless a **project** rule matches. This action does not pass `bypass` and does not write or default-allow all Bash.

`RAVENCLAW_HOME` is set to `${{ runner.temp }}/ravenclaw-home`. It is outside the checkout, so a repository cannot bring its own `config.yaml` or hooks for it.

## Do not run it on pull requests from forks

`--trust-project` lets the checkout's `.ravenclaw/` hooks, plugins, language servers and allow rules run. In a pull request, its author controls these files and your job's secrets are in reach. `pull_request_target` and `workflow_run` have secrets even for forks. Skip those pull requests:

```yaml
if: github.event.pull_request == null || github.event.pull_request.head.repo.full_name == github.repository
```

This condition does not see a `workflow_run` job that checks out a pull request by hand. Do not use the action there.

The flag needs `raven` 0.1.34 or later, and the action stops with an error on an older one. Use the action and `raven-version` of the same release.

## Required: `.ravenclaw/permissions.json`

Commit an explicit allow list in the working directory. Prefix match: `bun test` also allows `bun test packages/core`.

```json
[{ "tool": "Bash", "spec": { "command": "bun test" }, "behavior": "allow" }]
```

The step fails if that file is missing or empty. Do not add a `*` / empty-spec Bash allow unless you intend to permit every command.

## Consumer snippet

```yaml
# .ravenclaw/permissions.json must exist in the repo (see above).
- uses: actions/checkout@v7
- uses: YeonwooSung/RavenClaw/.github/actions/raven-exec@v0.1.34
  with:
    prompt: run bun test
    working-directory: .
    raven-version: 0.1.34   # optional; omit if `raven` is already on PATH
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
    # or OPENAI_API_KEY / local OPENAI_BASE_URL
```

In this repository (after `bun install` and putting `raven` on PATH):

```yaml
- uses: ./.github/actions/raven-exec
  with:
    prompt: run bun test
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

## Inputs

| Name | Required | Default | Meaning |
|---|---|---|---|
| `prompt` | yes | | Passed to `raven exec` |
| `working-directory` | no | `.` | Project root that owns `.ravenclaw/permissions.json` |
| `raven-version` | no | (empty) | `@ravenclaw/cli` version or tag. Leading `v` is stripped. Empty: use `raven` on PATH, else install latest |

When `raven` is missing (or `raven-version` is set), the action runs `oven-sh/setup-bun` if needed and `bun install -g @ravenclaw/cli[@version]`.

## Failure

The step fails when:

- `.ravenclaw/permissions.json` is missing or empty
- `raven exec` exits nonzero (`completed` is the only success reason)
- JSONL contains `reason: model_error`

## Env

Same BYOK keys as the CLI (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …). The action does not accept a key input.
