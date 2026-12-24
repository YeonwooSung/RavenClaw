# Security

RavenClaw is a **local** coding agent. It runs as your OS user, can read and edit the workspace, and can run a shell. There is no RavenClaw backend and no network sandbox.

## Do not send secrets

Never put API keys, `.env` contents, or `~/.ravenclaw/.env` in issues, PRs, or logs.

- `raven doctor` and `raven config` print `set (N chars)` / `unset` only.
- `raven setup` writes `.env` mode `0600`.
- Writes under `~/.ssh/id_*` and `$RAVENCLAW_HOME/state.db` are hard-denied.
- `safetyCheck` also denies `.git/` writes, credential-like names, and shell rc for `Edit` / `Write` / `ApplyPatch`.

If you already pasted a key, rotate it at the provider and treat it as burned.

## Project trust

A repository can contain files that run commands on your machine or allow commands without asking. RavenClaw ignores them until you trust the project:

| In the project | Before trust | After `raven trust` |
|---|---|---|
| `.ravenclaw/hooks.json` | ignored | runs |
| `.ravenclaw/lsp.json` | ignored | starts language servers |
| `.ravenclaw/plugins/` | ignored | adds tools (they still ask) |
| `allow` rules in `.ravenclaw/permissions.json` | ignored | apply |
| `deny` and `ask` rules | apply | apply |
| Settings of the repository's own git configuration that are not known to be harmless | RavenClaw does not read the git state (`unknown`), create or remove worktrees, commit or show `/diff`; read-only git commands ask | run as git does |
| Git hooks | off in RavenClaw's own git calls; read-only git commands ask if `core.hooksPath` is set, or if there is a hook other than those that git starts only for commits, checkouts, merges, pushes and the like | run as git does |
| `AGENTS.md`, `CLAUDE.md`, rules, skills, agents, memory | load | load |
| `.env` and `bunfig.toml` in the working directory | never read by `raven` | never read by `raven` |

When something was ignored, the session shows one notice that names it.

- `raven trust` trusts the project of the working directory. `raven trust --list` shows the list, `raven trust --revoke` removes the project. `--trust-project` trusts the project of the working directory for one run and stores nothing. There is no environment variable or project setting for it.
- **A session keeps the decision it started with.** After `raven trust` or `raven trust --revoke`, restart `raven` or use `/resume <id>`; `/new` is not enough. Restart `raven serve` and the Slack and Discord bots.
- **Trust covers later changes.** After `git pull` or a checkout of someone else's branch, the new hooks and rules are in effect. Review changes under `.ravenclaw/` as you review code, and revoke trust when you no longer want that.
- A project is the git repository, by real path, or the folder itself outside git. Linked worktrees belong to their main repository if that repository lists them. A repository inside a trusted folder, such as a submodule, is a project of its own. Trust belongs to the path: another repository put at the same path later is trusted too.
- The list is `$RAVENCLAW_HOME/trusted-projects.json` (mode `0600`). If it is damaged, no project is trusted.
- Before trust, git works as usual in a plain repository. Plain means: only settings that `git init`, `git clone`, Git LFS or a common host write, and a few harmless extras (`fetch.prune`, `rerere.enabled`, `merge.conflictStyle`, git-flow's branch names and prefixes), with harmless values. A local `alias.*`, `credential.helper` or `commit.template` makes a repository not plain; the same settings in your own `~/.gitconfig` do not. `core.hooksPath`, which husky sets, matters only for the git commands in Bash. RavenClaw's own git calls also run without hooks, file system monitors and git's network access there, so automatic job commits skip your global hooks and the result says so. Partial clones and submodule folders are not plain. The check needs git 2.26 or newer (`git config --show-scope`); with an older git no untrusted repository counts as plain.
- Filters from your own `~/.gitconfig` keep working. With Git LFS there, creating a worktree can contact the LFS server that the repository names in `.lfsconfig`, as `git checkout` does.
- `.gitattributes` alone runs nothing: it can only name filters and drivers that a git configuration defines.
- An "always allow" that a tool stores for the project goes to `$RAVENCLAW_HOME/project-permissions.json` while the project is not trusted. It keeps working in later sessions and does not turn on the project's own rules.

RavenClaw does not write its state below `.ravenclaw/` through symbolic links that a repository brings, with or without trust: a linked file is refused, and so is a linked folder that leaves the project. It creates a worktree only where nothing exists yet.

What trust does not do:

- These checks look at the files right before git runs or a file is written. They do not stop another process that already runs on your machine and changes the files in between.
- The agent cannot trust a project with `raven trust` or `--trust-project` from its Bash tool, and file tools need your approval every time to write the two files above. A shell command that you approve, or that your own allow rules match, can still do anything you can, including writing those files.
- Project instructions, skills and agents are text for the model and load without trust. An untrusted repository can still try to talk the model into something, so read what you approve.
- A read-only command such as `cat` runs without a question if the path in its text is inside the workspace. If that path is a symbolic link that a repository brings, the command shows the file it points to, also outside the workspace.
- MCP servers from your own `config.yaml` start in the project directory. A command such as `npx <name>` may pick up files there.
- Commands you run yourself (`!cmd`, `raven play`, `git`) and commands you approve use the project's files as usual, such as `package.json` scripts or a `Makefile`.
- `bun packages/cli/src/index.ts` skips the launcher, so Bun itself reads `.env` and `bunfig.toml` of the working directory. Use `raven` or `bun run raven`.

## Report a vulnerability

Use [GitHub Security Advisories](https://github.com/YeonwooSung/RavenClaw/security/advisories/new) for anything that could let a prompt or tool call:

- exfiltrate keys or the session database
- write outside the intended workspace
- skip a permission deny
- run a repository's code or apply its allow rules before the project is trusted

Include RavenClaw version (`raven --version`), a minimal repro, and **redacted** logs. Do not open a public issue for that class of bug.

## Supported versions

Please report against the latest tag on `main` (currently 0.1.x). There is no LTS line yet.

## What this project will not do

RavenClaw will not treat “the model ran a command I typed” as a vulnerability. It will treat unexpected file writes, leaked credentials in default output, or a bypass of `dontAsk` / deny rules as in scope.
