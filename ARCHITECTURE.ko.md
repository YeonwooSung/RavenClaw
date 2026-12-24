# RavenClaw 아키텍처

English: [ARCHITECTURE.md](ARCHITECTURE.md)

이 문서는 RavenClaw의 런타임 구조와 설계 불변식을 소스 기준으로 정리한다. RavenClaw는 Bun/TypeScript로 작성된 BYOK 코딩 에이전트다. 회사 백엔드는 없다. 라이선스는 Apache-2.0이다. 호스트가 달라도 루프는 하나이며, 권한 모드에 bypass/yolo는 없다.

관련 문서:

- [README.md](README.md)
- [SLASH_COMMANDS.ko.md](SLASH_COMMANDS.ko.md)
- [CONTRIBUTING.md](CONTRIBUTING.md)
- [docs/headless.md](docs/headless.md)
- 구현됨: [2026-09-16-session-as-job-roadmap.md](docs/superpowers/specs/2026-09-16-session-as-job-roadmap.md) (`ea56edd`, closeout `0ef1554`); [job-host state](docs/superpowers/specs/2026-09-17-job-host-state-roadmap.md) (`6e56764`); [rewind persist-before-reset](docs/superpowers/specs/2026-09-18-rewind-persist-and-todo-projection.md) (`048deff`); [cancel abort-pair / reset-on-resume / follow-up persist](docs/superpowers/specs/2026-09-18-cancel-reset-followup.md) (`5eefdde`); [no-job todo revert](docs/superpowers/specs/2026-09-18-no-job-todo-revert.md) (`be5a4a7`); [stream version / continuationToken](docs/superpowers/specs/2026-09-18-stream-version-token.md) (`c9c4871`); [keep-id `/clear`](docs/superpowers/specs/2026-09-18-keep-id-clear.md) (`edeb611`); [parent tree-stop](docs/superpowers/specs/2026-09-18-parent-tree-stop.md) (`9901d0e`); [rewind recovery / schema v11 / async `createSessionEngine`](docs/superpowers/specs/2026-09-20-rewind-recovery-v11.md) (`dc45aec`); [leftover-ask abort-pair](docs/superpowers/specs/2026-09-20-leftover-ask-abort-pair.md) (`067bfba`); [HTTP POST clear](docs/superpowers/specs/2026-09-20-http-post-clear.md) (`a53be93`); [Grep/Glob docker-exec](docs/superpowers/specs/2026-09-21-grep-glob-docker-exec.md) (`a52eab1`); [ignored dismiss](docs/superpowers/specs/2026-09-21-ignored-dismiss.md) (`22a55c1`); [bounded LSP depth](docs/superpowers/specs/2026-09-21-lsp-depth.md) (`6c797d1`); [instruction files `/config`](docs/superpowers/specs/2026-09-21-instruction-files-config.md) (`0a1176f`); [WorkspaceFs docker](docs/superpowers/specs/2026-09-21-workspacefs-docker.md) (`9c8d9db`); [NotebookEdit docker](docs/superpowers/specs/2026-09-21-notebookedit-docker.md) (`6d439b6`); [dismiss-on-message](docs/superpowers/specs/2026-09-21-dismiss-on-message.md) (`061d23c`) (이전: [eve-inspired](docs/superpowers/specs/2026-09-15-eve-inspired-roadmap.md), implemented)
- 선행 분석: [eve-analysis.ko.md](docs/research/eve-analysis.ko.md), [y0-analysis.ko.md](docs/research/y0-analysis.ko.md)

---

## 설계 불변식

아래 규칙은 구현 편의로 우회하지 않는다.

**`queryLoop`는 하나다.** 모델 요청 생성, 스트리밍, 재시도와 대체 모델 선택은 `model-executor.ts`에서 처리한다. `tool-outcome.ts`에서 도구 반환값을 판정해 이벤트와 저장된 메시지에 같은 결과를 기록한다.

`verification.ts`는 한 턴의 변경과 검증을 추적한다. 같은 작업 트리에서 동기 실행되는 하위 에이전트도 이 상태를 공유한다. 마지막 변경 후 포그라운드 검사가 성공해야 하며 실패한 명령은 같은 명령으로 다시 성공해야 한다. 모델에 최대 두 번 재시도를 요청한다. 해결되지 않으면 `verification_failed` 또는 `completed_unverified`로 끝낸다. CLI는 기본 활성화되며 SDK에서는 `flags.verifyOnStop`으로 켠다. 셸 명령 판정에는 한계가 있어 배포 전 CI를 별도로 실행해야 한다. [코딩 평가](docs/benchmark.md)에서는 외부 채점기로 변경 결과를 확인한다.

구현은 `packages/core/src/loop/query-loop.ts`에만 있다. Ink, OpenTUI, `exec`, `acp`, `serve`, Slack, Discord, SDK는 각자 루프를 다시 만들지 않는다. 호스트의 역할은 입력을 모으고, 권한 질문을 중계하고, 스트림을 그리는 것이다.

**호스트는 `SessionEngine.submitMessage`만 호출한다.** 엔진은 `packages/core/src/loop/session-engine.ts`의 `createSessionEngine`이 만든다. 사용자 한 번의 제출이 하나의 `Turn`이 되고, 그 안에서 `queryLoop`가 라운드를 돌린다. 호스트가 `provider.stream`을 직접 부르거나 툴을 직접 실행하지 않는다.

**persist-before-execute와 pairing은 법이다.** assistant의 `tool_use`는 `persistToolCalls`로 먼저 저장한 뒤에만 실행한다. 모든 `tool_use.id`는 정확히 하나의 `role: 'tool'` 메시지와 짝을 이룬다. 권한 거절, abort, persist 실패도 예외가 아니다. 짝 없는 `tool_use`는 resume 때 재실행하지 않고 `incomplete` 툴 메시지로 고정한다. 구현은 `packages/core/src/loop/pairing.ts`다.

**leftover-ask / `dontAsk` / `acceptEdits`는 서로 다르다.** 툴의 `checkPermissions`가 `ask`를 반환한 상태가 leftover-ask다. `default`는 그 leftover를 호스트에게 묻는다. `acceptEdits`는 트리 안 `Edit` / `Write` / `ApplyPatch`(그리고 일부 `Memory` 경로)만 승격한다. `dontAsk`는 leftover를 거절로 바꾼다. 트리 안 파일 편집과 읽기 전용 툴은 예외로 허용하지만, `Fetch`와 `AskUser`는 읽기 전용이어도 거절한다. bypass/yolo 모드는 없다. `dontAsk`는 bypass가 아니다.

**턴 시작 시 도구 목록의 상한을 정한다.** 첫 요청에서 `frozenToolNames`를 기록하고, 이후 요청에서는 현재 실행 가능한 이름만 남긴다. 스킬이 제한한 도구는 다음 요청부터 제외한다. 뒤늦게 추가된 MCP 도구는 `ToolSearch`와 `ToolCall`로 접근한다.

**광고는 included 세션만.** `session.funding === 'included'`일 때만 피드에 접촉한다. `@ravenclaw/ads`는 `@ravenclaw/core`를 import하면 안 된다. 빈 `ads.feedUrl`은 소켓을 열지 않고 house floor만 쓴다. BYOK 세션은 광고 피드를 보지 않는다.

**클린룸.** 선행 제품의 계약(루프 의미, pairing, persist-before-execute)만 참고한다. 소스, 프롬프트, 브랜드 문자열을 복사하지 않는다. builtin 스킬은 `Claude` / `Anthropic` 문자열을 금지한다.

---

## 저장소 레이아웃

워크스페이스는 Bun monorepo다. 루트 `package.json`의 workspaces는 `packages/*`다.

| 패키지 | 경로 | 책임 |
|---|---|---|
| `@ravenclaw/core` | `packages/core` | `queryLoop`, `SessionEngine`, 툴, 권한, 세션 스토어, compact, MCP 브리지, 스킬, cron, Provider 포트. 모델 역할과 가격은 `src/cost/models.ts`. `src/orchestration/`은 Agent 툴(자식 엔진 스폰)과 child worktree를 담당하며, `tools/`가 import하면 안 되는 유일한 레이어다 |
| `@ravenclaw/providers` | `packages/providers` | Anthropic Messages, OpenAI Chat Completions, OpenAI Responses, included gateway. `core`를 구현체로 끌어오지 않는다 |
| `@ravenclaw/ads` | `packages/ads` | 1st-party 광고 레이아웃, house floor, entitlement probe. `@ravenclaw/core` / `ink` / `react`를 import하지 않는다 |
| `@ravenclaw/cli` | `packages/cli` | `raven` 바이너리. Ink TUI, OpenTUI 부트, `exec` / `acp` / `serve` / `slack` / `discord` / `pairing` / `cron` |
| `@ravenclaw/tui-opentui` | `packages/tui-opentui` | StreamEvent 줄 단위 뷰. Ink를 대체하는 호스트 표면만 담당 |
| `@ravenclaw/acp` | `packages/acp` | Agent Client Protocol JSON-RPC. 에디터가 leftover-ask에 답할 수 있게 한다 |
| `@ravenclaw/sdk` | `packages/sdk` | `createRavenSession`. Ink, 광고, CLI 없이 루프를 임베드한다 |
| `@ravenclaw/durable` | `packages/durable` | 고르면 쓰는 형제 런타임. 자기 저장소만 쓴다. `queryLoop`가 아니고 SDK가 import한다. CLI는 `raven durable`에서 `createDurableSession`으로만 닿는다. |

`core`는 `@ravenclaw/providers`를 import하지 않는다. 호스트가 `createProvider`로 구현체를 만들어 엔진에 넘긴다. `ads`는 CLI가 included 세션일 때만 붙인다.

CLI는 `raven durable`을 위해 `@ravenclaw/sdk`를 의존한다. SDK는 CLI를 의존하지 않는다. `raven durable`은 `queryLoop`와 `state.db`를 열지 않는다. `decidePermission`은 Bash를 승격하지 않는다. 그 호출 뒤에 이 호스트의 `dontAsk`는 일반 leftover Bash를 실행한다. `matchesDangerousPattern`이나 `matchesDestructiveGit`에 맞는 명령은 `permission_denied`다. `queryLoop` 호스트는 그대로다.

설계 메모는 `docs/superpowers/specs/`에 있다. 선행 연구 노트는 `docs/research/`다. 그 노트는 계약 참고용이며 복제 대상이 아니다.

---

## 런타임 토폴로지

모든 표면이 같은 허리로 모인다.

```mermaid
flowchart TD
  user[User]
  ink[Ink TUI]
  opentui[OpenTUI]
  execHost["raven exec"]
  acpHost["raven acp"]
  serveHost["raven serve"]
  slackHost["raven slack"]
  discordHost["raven discord"]
  sdkHost["SDK createRavenSession"]
  engine[SessionEngine.submitMessage]
  loop[queryLoop]
  provider[Provider.stream]
  tools[Tools]
  perms[decidePermission]
  store[SessionStore]

  user --> ink
  user --> opentui
  user --> execHost
  user --> acpHost
  user --> serveHost
  user --> slackHost
  user --> discordHost
  user --> sdkHost

  ink --> engine
  opentui --> engine
  execHost --> engine
  acpHost --> engine
  serveHost --> engine
  slackHost --> engine
  discordHost --> engine
  sdkHost --> engine

  engine --> loop
  loop --> provider
  loop --> tools
  tools --> perms
  loop --> store
  engine --> store
```

호스트는 세션 락을 잡고, 시스템 프롬프트를 만들고, 툴 풀을 조립한 뒤 `submitMessage`를 호출한다. `queryLoop`가 모델 스트림, leftover-ask, persist, pairing, compact를 소유한다. Slack/Discord는 `raven serve`의 어댑터가 아니다. 같은 `queryLoop`를 쓰는 형제 호스트다.

세션 락 holder 이름은 `tui` | `serve` | `exec` | `cron` | `acp` | `sdk` | `slack` | `discord`다. TTL은 120초, renew는 30초다. 한 세션 id에는 라이브 writer가 하나다.

---

## 부트 경로

엔트리는 `packages/cli/src/index.ts`의 `main`이다.

1. `parseArgv` (`packages/cli/src/args.ts`)가 커맨드와 플래그를 읽는다. 패키지의 bin은 셸 스크립트 `bin/raven`이고 `bun --config=/dev/null --env-file=/dev/null src/index.ts`를 `exec`한다. 그렇게 하지 않으면 Bun이 작업 디렉터리에 있는 `bunfig.toml`의 `preload`를 실행하고 `.env` 파일을 읽는다. `bun run raven`도 같은 플래그를 넘긴다.
2. 키가 필요 없는 커맨드(`help`, `version`, `sessions`, `show`, `rm`, `search`, `export`, `title`, `doctor`, `config`, `init`, `setup`, `completions`, `mcp`, `skills`, `pairing`, `trust`, cron의 list/add/rm/on/off)는 `bootCli` 전에 처리한다.
3. 키가 필요한 경로(`interactive`, `resume`로 열기, `exec`, `acp`, `smoke`, `serve`, `slack`, `discord`, cron `tick`/`watch`)는 `ensureHomeDir` 후 `bootCli` (`packages/cli/src/engine.ts`)를 탄다.

`bootCli`가 하는 일:

- `loadConfig({ home, flags })`로 설정을 해석한다.
- `$RAVENCLAW_HOME/state.db`에 SQLite WAL 스토어를 연다.
- included gateway를 probe한다. `--provider`가 있으면 BYOK를 선호한다. headless 표면에서 gateway가 `placementRequired`를 주면 신규 세션은 BYOK로 남는다.
- `createProvider`로 Provider를 만든다.
- `createSession !== false`이면 `openEngine`이 세션, 락, 시스템 파트, 툴 풀, MCP, 훅, `SessionEngine`을 만든다. `TerminalBackend`는 한 번만 만들고 Bash, Grep/Glob, 여섯 파일 툴 팩토리(`createReadTool` / `createWriteTool` / `createEditTool` / `createApplyPatchTool` / `createListDirTool` / `createReadSubtreeTool`), NotebookEdit, Memory (`createMemoryTool`)에 같은 객체를 넘긴다.

기본 대화형 경로는 `lockHolder: 'tui'`로 Ink `App`을 render한다. `--tui opentui`면 `runOpenTuiApp`이다.

`exec` / `smoke` / `serve`는 `parseArgv`가 `flags.dontAsk = true`를 강제한다. `acp`는 강제하지 않는다. 에디터가 leftover-ask에 답할 수 있게 기본은 `default`다. 무인 ACP는 `--dont-ask`를 넘긴다.

---

## 호스트 상세

### Ink TUI (기본)

`packages/cli/src/app.tsx`의 `App`이 기본 호스트다. `bootCli`가 만든 `CliRuntime`을 받아 `engine.submitMessage`를 돌린다.

- Shift+Tab은 `default → acceptEdits → plan → default`를 순환한다. `dontAsk`는 순환에 들어가지 않는다.
- Escape는 `engine.abort()`로 현재 턴을 끊는다.
- `!cmd` / `/bash`는 모델 없이 로컬 셸을 실행한다.
- 프롬프트 히스토리는 `~/.ravenclaw/prompt-history.jsonl`이다.
- `@path` / `@agent`는 파일 내용 또는 스페셜리스트 이름을 펼친다.
- 빈 submit은 macOS에서 클립보드 PNG를 붙일 수 있다.
- 턴 중 입력은 `/queue`로 다음 턴에 붙고, `/steer`는 라이브 턴에 주입한다.
- 트랜스크립트 표시 창은 `TRANSCRIPT_WINDOW = 200` (`packages/cli/src/transcript.tsx`)이다. 스토어의 전체 히스토리 한도가 아니다.
- included 세션이면 `AdDock`이 붙을 수 있다. BYOK면 붙지 않는다.
- 15초마다 cron ticker가 due job을 태운다.

슬래시 처리의 공통 부분은 `packages/cli/src/slash/dispatch.ts`의 `dispatchSharedSlash`다. Ink와 OpenTUI가 같은 dispatcher를 쓴다. `quit` / `stop` / `clear` / `resume` / `diff` / `retry` / `queue` / `loop` / `bash`만 호스트 전용이다. `/follow`는 dispatch(엔진 one-slot). job 세션의 `/diff`는 cwd dirty가 아니라 `jobDiff`(`base...HEAD` ∪ dirty) 요약을 쓴다.

### OpenTUI

`--tui opentui`는 `packages/cli/src/opentui-app.ts`의 `runOpenTuiApp`이다. 뷰는 `@ravenclaw/tui-opentui`의 `createOpenTuiView`가 StreamEvent를 줄로 그린다. 엔진, 슬래시, cron ticker, queue, steer는 Ink와 같다. 루프를 다시 구현하지 않는다.

### `raven exec` (`dontAsk`)

원샷 호스트다. `parseArgv`가 `dontAsk`를 강제하고 `lockHolder: 'exec'`로 `bootCli`한다. `packages/cli/src/exec.ts`의 `runExec`는 `engine.submitMessage(prompt)`를 소비한다. `--json`이면 StreamEvent를 JSONL로 찍는다. 텍스트 모드에서 `level: 'warning'`인 `status` 이벤트는 stderr로 나간다.

`dontAsk`는 자동 허용이 아니다. 트리 안 `Edit` / `Write` / `ApplyPatch`와 읽기 전용 툴은 진행하고, leftover Bash는 프로젝트/유저/세션 allow rule이 없으면 거절한다. `Fetch`와 `AskUser`는 거절한다. 자세한 표는 [docs/headless.md](docs/headless.md)다.

`--tools-preset`은 `read` | `write` | `ci`다. `--allowed-tools`가 비어 있을 때만 풀을 채운다. `ci`는 Bash를 풀에 넣을 뿐 명령을 자동 허용하지 않는다. `--allowed-tools`가 있으면 preset보다 이긴다.

`--verify-on-stop`은 파일이 바뀌었는데 test/lint 명령이 없으면 nudge한다. TUI는 기본 on, exec/cron은 기본 off다. 루프가 테스트를 대신 돌리지는 않는다.

### `raven acp`

`packages/cli/src/acp-stdio.ts`가 stdin/stdout JSON-RPC를 `@ravenclaw/acp`의 `createAcpServer`에 넘긴다. `bootCli({ createSession: false, surface: 'headless', lockHolder: 'acp' })` 후 에디터의 `session/new` / `session/load`마다 `openNewSession` / `resumeRuntime`을 연다.

`--dont-ask`가 없으면 `askUserHost: true`다. leftover-ask는 에디터 permission 요청으로 간다. 에디터 Skip → `'ignored'`. `cancelled`는 여전히 deny. `--dont-ask`면 leftover는 거절이다. 어느 쪽이든 bypass가 아니다. permission timeout은 in-process waiter만 끊고 **deny를 persist하지 않는다** (Slack/Discord durable row와 같은 법칙).

ACP `session/new`는 cwd, model, MCP 서버 목록을 overlay할 수 있다. 이미지 블록은 `UserSubmitInput.images`로 매핑한다.

### `raven serve` (루프백 + HMAC)

장기 실행 루프백 HTTP 호스트다. Slack/Discord의 부모 어댑터가 아니다.

- `GATEWAY_SECRET` 또는 `RAVEN_SERVE_SECRET`이 필요하다.
- bind는 `127.0.0.1` / `localhost` / `::1`만 허용한다. 기본은 `127.0.0.1:8787`.
- `dontAsk`를 강제하고 `lockHolder: 'serve'`다. (`/v1/turn` 경로. 아래 세션 라우트는 다름.)
- `POST /v1/turn`은 `Authorization: Bearer <secret>`이 필요하다. body는 `{ text, sessionKey? }`다. 같은 `sessionKey`는 `~/.ravenclaw/gateway/sessions.json`에 세션 id를 고정한다. 응답은 `{ text, end, sessionId, notice? }`이고 `notice`에는 `status` 경고가 담긴다.
- `GET  /v1/session/:id` — 재연결 스냅샷 `{ id, title?, job?, jobAutoCommit, pendingAsks, lastSeq, permissionMode, live, lastEnd?, jobError?, queued, version: 1, continuationToken }` (Bearer). 없으면 404 (생성하지 않음). `live`는 턴 진행 중 true. `jobAutoCommit`은 항상 boolean. `queued`는 one-slot follow-up 텍스트 또는 `null`. `lastEnd` / `jobError`는 세션에 있을 때만 포함. `version`은 serve-wire 프로토콜(`1`). `continuationToken`은 `lastSeq`와 같은 커서의 opaque tip 핸들(`base64url({ v:1, s, q })`). `?version=`은 알 수 없거나 잘못된 값이면 400. 스냅샷의 `?after=` / `?continuationToken=`은 무시한다.
- `GET  /v1/session/:id/stream` — NDJSON `{ version: 1, seq } & StreamEvent` (Bearer). `after`와 `continuationToken`이 없으면 live tail. `?after=<seq>`는 `seq > after`를 재생한 뒤 tail. `after=0`은 처음부터. `?continuationToken=`은 같은 커서의 호스트용 별칭(`after=q`). 한 요청에 두 resume 키가 있으면 400 `resume conflict`. `?version=`은 알 수 없거나 잘못된 값이면 400. 스트림을 닫는 것은 detach이며 cancel이 아니다.
- `POST /v1/session/:id/submit` — `{ text }` → `submitMessage({ text, turnPolicy: 'queue' })`, **202** `{ accepted, sessionId }`. 없는 세션은 **default** permission mode로 만든다 (`dontAsk` 아님). 턴이 끝나면 serve가 `runFollowupAfterSubmit`(in-process one-slot epilogue; 이번 submit이 `lastEnd`를 쓰지 않으면 skip)을 호출할 수 있다.
- `POST /v1/session/:id/resolve` — `{ callId, allow }` 또는 `{ callId, answer }`가 먼저 live waiter를 처리하고, 없으면 `applyAskAnswer`. optional `answer`는 `'ignored'`와 `'allow_always'`를 포함한다. `allow`/`answer`가 어긋나면 400. crash-resolve는 **pair only**. 스펙: [`2026-09-21-ignored-dismiss.md`](docs/superpowers/specs/2026-09-21-ignored-dismiss.md).
- `POST /v1/session/:id/cancel` — body에 optional `{ turnId? }`. 라이브 부모에서 stale `turnId` → **200** `{ ok: true, status: 'no_active_turn' }` (reconnect guard; walk 없음). 라이브 부모(`turnId` 생략 또는 일치) → `abort('cancel')`, join 없이 **202** `{ ok: true }`. 라이브 cancel은 자손 tree-stop이고, 이 세션 leftover-ask는 cancelled epilogue에서 I2 abort-pair한다. idle 부모 + 이 세션 leftover-ask 및/또는 자손 leftover-ask/live turn은 `whenTreeStop()` 후 **200** `{ ok: true }`. idle 부모 + 일 없음은 **200** `{ ok: true, status: 'no_active_turn' }`. `abort('interrupt')`는 이 세션만 abort-pair한다 (tree-stop 아님). 스트림은 cancel 경로에서 이 세션 I2와 tree-stop 뒤 owned unpaired 행이 남을 때만 `cancelled, ask still pending`을 낸다 (aborted에는 없음). 스펙: [`2026-09-20-leftover-ask-abort-pair.md`](docs/superpowers/specs/2026-09-20-leftover-ask-abort-pair.md).
- `POST /v1/session/:id/compact` — `compactNow()` (`liveTurn !== null`이면 큐).
- `POST /v1/session/:id/clear` — `engine.clearKeepId()`를 await하고 **200** `{ ok: true, notice: 'session cleared' }` 또는 **200** `{ ok: false, notice }`를 돌려준다 (엔진 문자열 그대로). 빈 body OK; invalid JSON은 400 `{ error: 'invalid json' }`. 없는 세션은 404 (생성하지 않음). 202/204가 아니다. tree-stop은 `/cancel`에 남긴다 (`abortCachedDescendants` / `whenTreeStop`). persist 실패와 `pending permission ask`도 200이다. 스펙: [`2026-09-20-http-post-clear.md`](docs/superpowers/specs/2026-09-20-http-post-clear.md).
- `POST /v1/session/:id/pr` — optional `{ title, body }` → 세션 shadow에서 draft PR (기본 off; 모델 턴 아님). 200 `{ ok, notice, snapshot? }`. job 없음/dirty tree는 notice이지 5xx가 아니다.
- `POST /v1/session/:id/followup` — `{ text }` → one-slot `setFollowup` (persist-then-assign); 200 `{ ok: true, queued }` 또는 400. `DELETE …/followup`도 같은 순서로 clear; 200 `{ ok: true, queued: null }`. `/queue`도 `SuggestFollowups`도 아니다.
- `POST /v1/session/:id/edit` — `{ text }` → `rewindLast()` 후 `submitMessage`. 빈 text → 400. rewind 거절 → 200 `{ ok: false, notice, droppedText? }`. 성공 → **202** `{ accepted, sessionId, notice, droppedText? }` 후 fire-and-forget submit (`/submit`과 같은 follow-up epilogue).
- `GET  /v1/session/:id/diff` — 먼저 pending job rewind reset을 끝낸 뒤 (`maybeFinishRewindReset`) read-only job range: `baseCommitSha...HEAD` ∪ dirty (`jobDiff`). 200 `JobDiff` (`ok: true`, `create|update|delete|rename` 파일 목록) 또는 `{ ok: false, notice }` (job 없음 / git 실패). 모델 턴이 아니다. GET snapshot은 reset하지 않는다.
- `POST /v1/turn`은 dontAsk one-shot으로 남는다. `/v1/turn`으로 연 세션은 `dontAsk`가 찍히므로 leftover-ask는 deny다. `/v1/turn`의 `?after=` / `?version=` / `?continuationToken=`은 무시한다.
- `POST /webhooks/<route>`는 `X-Raven-Signature: t=<unix>,v1=<hmac-sha256 of t.body>`다. skew는 5분. 각 delivery는 새 세션이다. 툴은 `Read` / `Grep` / `Glob` / `Fetch` / `WebSearch`만.
- `GET /health`는 `{ ok: true }`.
- 세션당 single-flight다. 15초 mailbox poller가 child Agent mail을 `[mailbox]` 턴으로 깨운다.

### `raven slack`

Socket Mode 봇이다. 공개 URL이 필요 없다. `config.yaml`의 `slack.enabled: true`와 `appToken` (`xapp-`) / `botToken` (`xoxb-`)가 필요하다. 시크릿은 env/`~/.ravenclaw/.env`의 `SLACK_APP_TOKEN` / `SLACK_BOT_TOKEN`으로 채울 수 있다.

- `lockHolder`는 `slack`이다.
- allowlist: `allowFrom`에 없는 user는 거절한다.
- 채널은 `channels`에 있어야 한다. 비어 있으면 채널 메시지를 무시한다. DM은 allowlist만 통과하면 된다.
- `mentionOnly` 기본값은 true다.
- DM은 `default`(leftover-ask), 채널/스레드는 `dontAsk`다.
- DM leftover-ask는 Allow / Deny / Skip. Skip은 `'ignored'`. 120초 durable timeout은 행을 남긴다. 비-DM은 묻지 않고 deny다.
- 세션 키: DM은 `raven:slack:<team>:<userId>`. 비-DM은 어댑터가 항상 `threadId`를 넘기므로 `raven:slack:<team>:<channel>:<threadTs||messageTs>`다. 3파트 채널 키 헬퍼는 있지만 라이브 경로에서는 쓰이지 않는다.
- 인메모리 dedupe는 `team:channel:ts`다. Discord처럼 SQLite ledger를 쓰지 않는다.
- `createChatSessionHost`로 serve와 같은 세션 맵/mailbox를 재사용한다. serve HTTP를 경유하지 않는다.

### `raven discord`

Gateway 봇이다. `discord.enabled: true`와 `DISCORD_BOT_TOKEN`이 필요하다.

- `lockHolder`는 `discord`다.
- allowlist + DM pairing. `allowFrom`에 없거나 pairing되지 않은 DM은 `pair-dm`이 된다. 봇이 `pair with: raven pairing approve <code>`를 보낸다.
- 길드 채널은 `channels`에 있어야 하고, `mentionOnly`면 멘션이 필요하다.
- DM은 `default`, 길드/스레드는 `dontAsk`다. durable DM은 timer-deny하지 않는다. `pending_asks` 행이 남는다 (timeout은 in-process waiter만 끊음). DM leftover-ask 텍스트 `skip`/`ignore`/`ignored`는 `'ignored'`다. 길드 메시지의 leftover는 묻지 않고 deny다.
- 세션 키: DM은 `raven:discord:dm:<channelId>`, 길드는 `raven:discord:<guildId>:<channelId>`, 스레드는 `raven:discord:<guildId>:<channelId>:<thread>`.
- inbound ledger는 `state.db`의 `deliveries` 테이블이다. 키는 `discord:<messageId>`. TTL 24시간. 같은 메시지를 두 번 돌리지 않는다.

### `raven pairing`

Discord DM pairing만 관리한다. Slack pairing은 없다.

- 저장: `~/.ravenclaw/pairing.json` (승인), `~/.ravenclaw/pairing-pending.json` (대기). mode `0600`.
- 코드 TTL은 10분. 같은 user의 미만료 코드는 재사용한다.
- `raven pairing` / `list`: 승인·대기 목록.
- `raven pairing approve <code>`: pending을 store로 옮긴다.
- `raven pairing revoke discord <userId>`: 승인을 지운다.

### SDK `createRavenSession`

`packages/sdk/src/index.ts`는 Ink, 광고, CLI 없이 루프를 연다. included gateway는 CLI 관심사다. SDK는 BYOK만 만든다.

```ts
import { createRavenSession } from '@ravenclaw/sdk'
const session = await createRavenSession({ cwd: process.cwd(), store: 'memory', provider })
```

`store: 'memory'`면 인메모리, 생략이면 `$RAVENCLAW_HOME/state.db`다. lock holder는 `sdk`다. 기본 `askUser`는 항상 `deny`다. `trustProject`의 기본값은 false이고, SDK는 `raven trust` 목록을 읽지 않는다.

`createRootTools`는 라이브 CLI 루트 풀의 일부를 뺀다. SDK 기본 풀:

- `Read` `Grep` `Glob` `ListDir` `ReadSubtree`
- `Edit` `Write` `ApplyPatch`
- `Bash` `Skill` `TodoWrite`
- `SessionSearch` `Memory`
- `TaskOutput` `TaskStop`
- `AskUser` `SetOutput`
- `CronCreate` `CronList` `CronDelete` `CronSetEnabled`
- `EnterPlanMode` `ExitPlanMode`
- `tools.network === true`일 때만 와이어에 올라가는 `Fetch` `WebSearch`

SDK `createRootTools`에 없는 CLI 루트 툴: `NotebookEdit`, `TaskSteer`, `AddDir`, `LSP`, `EnterWorktree`, `ExitWorktree`. `Agent`는 양쪽 모두 `createSessionTools`가 뒤에 붙인다. network가 꺼져 있으면 `Fetch`/`WebSearch`는 deferred로 숨기고 `ToolSearch`/`ToolCall`을 붙인다.

---

## SessionEngine

`createSessionEngine`은 `async`이며 `Promise<SessionEngine>`을 반환한다. `job.pendingResetSha`가 있으면 construct가 `maybeFinishRewindReset`을 await한다(reset-fail는 throw하지 않는다). 세션 레코드, 메시지, 라이브 `Turn`, 태스크 레지스트리, 파일 히스토리, steering 큐를 소유한다.

이미지가 없고 텍스트가 비었거나 공백뿐인 프롬프트는 아래 단계 전에 경고 `empty prompt; nothing was sent`를 내고 `completed`로 끝난다.

`submitMessage`가 하는 일:

1. 세션 락을 renew하고 30초마다 갱신한다.
2. Rewind recovery (`maybeFinishRewindReset`) / `whenTreeStop`.
3. Idle (`liveTurn === null`)이면 이 세션+자손의 unpaired leftover-ask를 `applyAskAnswer(..., 'ignored')`로 `IGNORED_TEXT` persist-then-drop한 뒤 계속한다. persist 실패는 `pending permission ask`를 내고 user 행을 붙이지 않는다. `liveTurn !== null`이면 그대로 `pending permission ask`이고 ignore하지 않는다. 성공은 quiet (추가 status 없음). 스펙: [`2026-09-21-dismiss-on-message.md`](docs/superpowers/specs/2026-09-21-dismiss-on-message.md).
4. 첫 호출에서 `SessionStart` 훅을 돌린다.
5. `UserPromptSubmit`이 `preventContinuation`이면 그 턴을 멈춘다.
6. agent mailbox를 drain해 user 텍스트 앞에 `[mailbox]`를 붙인다. drain 실패 시 메일을 다시 넣는다.
7. user 메시지를 만들고 `persistUser`한다. persist 실패면 메시지를 되돌리고 던진다.
8. 제목이 비어 있으면 첫 줄로 제목을 잡는다(최대 50자).
9. `Turn`을 만들고 `queryLoop`에 넘긴다.
10. 끝나면 usage, compact generation, permission mode, cwd를 세션에 다시 쓴다.
11. 조건이 맞으면 persist-detached background review를 띄운다. included / `dontAsk` / headless에서는 켜지지 않는다.

`setModel(profile, provider?)`은 세션의 model id(`session.model = profile.id`)와 엔진이 들고 있는 `model` 바인딩(`provider`를 넘기면 `provider` 바인딩도)을 갱신하고 `upsertSession`한다. 이미 돌아가고 있는 `queryLoop`는 제출 시점의 `model` / `provider` / `turn.model`을 이미 잡았다. 라이브 라운드의 윈도우/가격/thinking은 바뀌지 않는다. 다음 턴부터 새 윈도우, 가격, `supportsThinking`, provider를 쓴다. TUI의 `/model`은 런타임 `ModelResolver.resolve(id)`의 결과로 이 메서드를 부른다.

`setPermissionMode`는 라이브 턴에도 즉시 반영한다. `plan`으로 들어갈 때 이전 모드를 `prePlanMode`에 저장하고, 나올 때 지운다. 시스템 파트의 volatile 줄 `Current permission mode:`도 같이 고친다.

`enqueueSteer` / `drainSteering`은 `/steer`와 `TaskSteer`가 쓰는 큐다. `bindDrainQueued`는 `/queue`의 다음 턴 텍스트를 루프에 넘긴다. `clearKeepId`는 같은 `session.id`와 같은 엔진을 유지한다. 자식 unpaired leftover-ask가 있으면 abort 전에 `pending permission ask`로 거부한다. 라이브 턴이면 `abort('cancel')` 후 idle을 기다리고 persist-first `store.clearConversation`한다. persist 실패는 memory를 바꾸지 않는다. job/worktree/락/MCP/자식은 유지. serve `POST /v1/session/:id/clear`는 `engine.clearKeepId()`를 await하고 **200** `{ ok, notice }`를 돌려준다. persist 실패와 `pending permission ask`도 200이다. 없는 세션은 404 (생성하지 않음). tree-stop은 `/cancel`에 남긴다. 이 경로에서 `openNewSession` / `close` / `mcpCloser`는 호출하지 않는다. `rewindLast`는 라이브 턴·running agent·unpaired pending ask가 없을 때만 동작하며 `{ ok, notice, droppedText? }`를 반환한다. 프롬프트가 compact 요약의 일부로만 남은 턴은 아무것도 저장하기 전에 거부한다. `job.pendingResetSha`가 있으면 먼저 `maybeFinishRewindReset`을 await한다. **job 세션** (`session.job`)은 `rewindToCheckpoint`: 대상을 찾아 존재하는지 확인하고(남는 행의 마지막 체크포인트, 요약이 가진 것도 포함. `baseCommitSha`는 compact나 clear가 없었거나 HEAD가 아직 그 커밋일 때만. 아니면 거부), 커밋되지 않은 변경과 대상에 포함되지 않은 커밋을 `refs/raven/rewind/<session id>/<timestamp>`에 저장(`session/save-uncommitted.ts`, 실패하면 rewind 거부), 드롭된 id에 대해 compact `rewind` persist, 대상 sha를 `job.pendingResetSha`에 upsert, 그 다음 job worktree에서 이전 체크포인트 sha(또는 `baseCommitSha`)로 `git reset --hard`, 해당 todo 스냅샷을 `session.todos`에 복원, `pendingResetSha` clear, `originalCwd ?? cwd` 아래 프로젝트 `.ravenclaw/todo.json` 재투영. persist 실패 시 HEAD와 마지막 user는 그대로. flag 기록 후 reset 실패 시 `pendingResetSha`와 `jobError`를 유지하고, construct / `submitMessage` / `rewindLast` / host `/diff`가 끝낸다. `submitMessage`에서 다시 실패하면 턴을 실행하지 않는다. `level: 'warning'`인 `status` 이벤트를 내고 프롬프트를 저장하기 전에 `rewind_pending`으로 끝나므로, 이후 커밋이 reset으로 사라지지 않는다. compact+flag는 한 SQLite write(`recordCompactAndUpsertSession`)다. `createSessionEngine`은 async recover 지점이다. GET snapshot은 엔진을 attach하지 않는다. projection 실패는 notice suffix (`ok`는 true). **job 없는 세션**은 `rewindLastTurn`(드롭된 턴의 파일만 undo + 마지막 user 턴 drop + 남은 assistant `todoSnapshot`으로 `session.todos` 복원 후 `session.cwd`의 `todo.json` 재투영)이다. checkpoint가 없는 예전 transcript는 todos를 건드리지 않는다. `/undo`는 파일만. serve `POST …/edit`와 TUI `/retry`는 rewind 후 `submitMessage`(또는 composer 복원)를 합성한다. `setFollowup` / `clearFollowup` / `getFollowup`은 `session.followup` one-slot(schema v10)이다. `writeFollowup`은 memory assign 전에 `upsertSession`한다. 호스트는 실제 턴 종료 후 `runFollowupAfterSubmit`을 호출한다 (persist된 `lastEnd`만; owned leftover-ask는 skip). `abort(kind?)`는 background review를 취소하고 라이브 턴을 abort한다. serve cancel은 `'cancel'`을 넘긴다. `abort('cancel')`은 자손 tree-stop이며, 이 세션 leftover-ask는 live 여부와 상관없이 abort-pair한다. 라이브 cancel의 this-session I2는 cancelled epilogue가 소유하고, idle cancel은 leftover flight를 시작한다. leftover/tree-stop persist는 `whenTreeStop()`을 await할 때 시작한다. `whenTreeStop()`은 `{ descendantWork, thisSessionWork }`를 반환한다. `abort('interrupt')`는 이 세션만 abort-pair한다 (tree-stop 아님; 부모 interrupt는 parked 자식 leftover-ask를 남긴다). idle this-session I2는 `lastEnd`를 만들지 않는다. 스트림은 cancel I2 + tree-stop 뒤 owned unpaired 행이 남을 때만 `cancelled, ask still pending`을 낸다 (aborted에는 없음). `liveTurnId()`가 serve `turnId` 가드를 받친다. `close`는 `SessionEnd` 후 락을 놓는다.

---

## `queryLoop` 페이즈

구현은 `packages/core/src/loop/query-loop.ts`와 `phases.ts`다. 한 라운드는 다음 순서다.

1. `beginRound` — abort / grace / `maxRounds`를 검사하고 `round`를 올린다.
2. `prepareContext` — `repairRoleAlternation`으로 짝 없는 `tool_use`를 고치고, 삽입된 툴 메시지를 persist한다. steering을 주입한다.
3. `maybeCompact` — 토큰이 임계를 넘으면 보호 꼬리를 남기고 중간을 요약한다.
4. `assembleRequest` — 시스템 파트, 메시지, frozen 툴 prefix, `maxTokens`를 모은다. thinking을 지원하지 않는 모델은 thinking 블록을 뺀다. grace 라운드는 툴을 비운다.
5. `streamModel` — Provider SSE를 소비한다. 재시도 최대 8회, 지수 백오프. 413/context overflow면 reactive compact 한 번. retryable이면 `--fallback-model`로 한 번 갈아탄다(`fallbackUsed` 표시). `modelResolver`가 있으면(cli/sdk는 항상 넘긴다) `resolve(fallback)`을 호출한다. ok면 `state.provider`, `state.model`, `turn.model`을 바꾸고 재시도한다. `ok:false`면 `fallback model <id> unavailable: <error>`를 내보내고 라이브 provider에서 기존 백오프를 이어 간다(included 세션은 provider kind를 넘지 않는다). resolver가 없으면 같은 provider에서 `turn.model` + `getModelProfile`만 바꾼다. 잘린 텍스트만 있으면 output token을 최대 64k까지 올린다.
6. `normalizeResponse` — abort면 `aborted`로 pair한다. 툴이 없으면 empty-completion ladder를 탄다. 툴이 있고 grace면 `tools_omitted`으로 pair하고 끝낸다.
7. `runToolRound` — **먼저** `persistToolCalls`한다. 실패면 `persist_failed`로 pair하고 실행하지 않는다. 그다음 `partitionToolCalls`로 배치를 나누고 `decidePermission` 후 실행한다.
8. `finalizeRound`는 도구 결과를 저장한다. 일시적인 busy 또는 locked 오류가 나면 50ms 후 같은 메시지 ID로 결과 저장만 한 번 더 시도한다. 저장에 실패하면 incomplete 기록을 시도하고 `results_persist_failed`로 종료한다.

`injectMidTurnHint` (`packages/core/src/prompt/cache.ts`)는 대화의 끝만 건드린다. 마지막 행이 tool 결과면 그 텍스트에 suffix하고, 아니거나 합치면 결과가 100k 한도를 넘을 때는 user 행을 추가한다. 그래서 요청은 user role로 끝난다. 다음 요청 전에 더하는 harness 안내(막힌 호출, 마지막 라운드)가 이 함수를 탄다. `/steer`와 queue 텍스트는 항상 배치의 모든 결과 뒤에 별도 user 행으로 들어가므로 오래된 결과를 비워도 남는다. empty nudge, verify-on-stop 같은 nudge는 `applyMidTurnHint`가 항상 새 행으로 추가한다. 마지막 tool 결과를 이미 보냈을 수 있기 때문이다. 응답을 먼저 persist하고 그다음 힌트를 persist한다. 추가한 행은 텍스트 블록에 `midTurn: 'hint'`(`/steer` 텍스트는 `'steer'`)를 달아 저장한다. 표시된 행은 턴을 시작하지 않는다. `/rewind`와 `/retry`는 앞의 프롬프트와 함께 버리고, role repair는 프롬프트와 합치지 않으며, `/branch`는 `hint` 또는 `steer`로 표시한다.

요청은 user role로 시작하고 끝난다. 기록이 응답 앞에서 잘렸으면 `(earlier conversation omitted)`를 먼저 보낸다. 이어진 user 행은 블록을 모두 유지한 채 한 메시지로 보낸다. 저장하지 않는 memory/learn nudge는 `assembleRequest`가 해당 프롬프트 바로 뒤에 붙이므로(`requestHints`) 이후 요청에서도 자리가 같다. Anthropic 어댑터는 assistant 메시지로 시작하거나 끝나는 요청에 재시도하지 않는 `ProviderError`를 던진다.

툴 호출 인자(`packages/providers/src/tool-calls.ts`): 어댑터는 모델이 쓴 순서대로 호출을 낸다. 인자가 완전한 JSON 객체가 되면 바로 낸다. 비었거나 잘못된 인자는 응답이 끝나기를 기다린다. 알려진 정상 stop reason 뒤에는 빈 인자가 `{}`가 되어 실행되고, JSON 객체가 아닌 인자는 input `{}`와 `parseError`(`message`, `raw`)가 된다. 그 밖의 stop reason이거나 stop reason이 없으면 비었거나 완성되지 않은 호출에도 `parseError`가 붙는다. 출력 한도에 걸렸거나, 응답이 보류됐거나(`refusal`, `content_filter`), 스트림이 끊긴 경우에만 버린다. Responses는 미완료 응답의 stop reason으로 `incomplete_details.reason`을 알린다. `parseError`가 있는 호출은 훅, 권한, `execute`를 거치지 않고, 원문 일부를 담은 `parse_failed` 결과를 받는다.

empty-completion ladder (`normalizeResponse`):

| 조건 | 동작 | cap |
|---|---|---|
| truncated stop, 툴 없음 | `TRUNCATION_NUDGE` | 3 |
| thinking만 있고 텍스트 없음 | `THINKING_ONLY_NUDGE` | 2 |
| 완전 빈 응답, fingerprint가 직전과 다름 | `EMPTY_COMPLETION_NUDGE` | 기본 3, 추정 비용(캐시된 토큰은 cache read 가격) > $0.25면 1 |
| `--json-schema`인데 `StructuredOutput`이 없음 | `STRUCTURED_OUTPUT_NUDGE` | 2 |
| verify-on-stop이고 파일이 바뀌었는데 test/lint가 없음 | `VERIFY_ON_STOP_NUDGE` | 2 |

응답이 보류되면(stop reason이 `refusal` 또는 `content_filter`) 위 nudge를 하지 않는다. stop reason을 알리는 경고를 내고 평소처럼 턴을 잇거나 끝낸다. 응답에 툴 호출이 있어도 경고하며, 대소문자는 구분하지 않는다.

같은 fingerprint의 빈 응답을 반복하면 nudge하지 않고 종료한다. persist할 내용이 없는 빈 assistant 행은 저장하지 않는다.

prefix freeze: `wireToolsForTurn`이 `frozenToolNames`를 한 번 찍고 그 이름만 와이어에 올린다. `ToolCall`로 frozen 이름이나 `ToolCall`/`ToolSearch` 자신을 다시 부르는 것은 거절한다. 스킬 `allowed-tools`는 턴 스코프 allow-list다. `Skill` / `EnterPlanMode` / `ExitPlanMode` / `Agent` / `ToolCall` / `ToolSearch`는 항상 남는다.

동일 도구와 인자에서 같은 결과가 세 번 나오면 다음 반복 호출을 막는다. 사용할 수 없는 도구를 요청한 라운드와 권한 거절이나 입력 오류로 모든 호출이 거부된 라운드도 정체로 센다. 최근 열 라운드 중 두 번 정체되면 다른 접근을 안내하고 다섯 번이면 도구 없이 결과와 한계를 보고하도록 한다.

---

## Pairing

`packages/core/src/loop/pairing.ts`는 툴 호출과 결과의 1:1을 강제한다. Discord DM pairing과는 다른 개념이다.

짝이 없을 때 쓰는 텍스트:

| reason | 텍스트 |
|---|---|
| `incomplete` | `incomplete: the process ended before this tool result was saved. The tool was not re-run.` |
| `tools_omitted` | `tools_omitted: tools were disabled on the final round; the call was not executed.` |
| `aborted` | `aborted: the turn was interrupted before this tool finished.` |
| `persist_failed` | `persist_failed: the tool call could not be saved; it was not executed.` |

`unknown_tool` / `parse_failed` / `execute_failed` / `permission_denied`도 모두 `role: 'tool'` 메시지다. 예외를 던져 짝을 깨지 않는다.

별칭: `Task` → `Agent`, `read_file` → `Read`, `write_file` → `Write`, `search_files` → `Grep`, `list_dir` → `ListDir`, `list_files` → `Glob`. 등록된 이름에 대상이 있을 때만 치환한다.

`loadSession`은 `repairRoleAlternation`으로 짝을 고친 메시지를 돌려준다. incomplete 행은 세션 락 holder가 `lockHolderId`를 넘길 때만 저장한다. 나중에 실제 결과가 오면 저장된 incomplete 행을 그 자리에서 대체한다. `resumeRuntime`은 락을 먼저 잡고 로드한다. resume이 실패하면 열려 있던 엔진은 락과 MCP 연결을 그대로 유지한다. 이 연결은 새 엔진이 열린 뒤에만 닫는다. resume 후 툴을 재실행하지 않는다.

---

## Permissions

파이프라인은 `packages/core/src/permissions/pipeline.ts`의 `decidePermission`이다.

순서:

1. session / user / project deny rule
2. 툴 `checkPermissions`
3. `safetyCheck` (`.git/`, credential, shell rc)
4. file hook (`pre_tool` / `PreToolUse`) — deny는 즉시, allow는 leftover-ask만 승격
5. `plan`이면 mutating 툴 거절. 예외는 cwd의 `.ravenclaw/plan.md`에 대한 `Edit`/`Write`
6. 보호된 하네스 설정에 쓰면 일회성 승인을 묻는다. `dontAsk`는 거절한다
7. leftover-ask에 allow rule이 있으면 허용
8. 모드 승격 / 거절

| 모드 | leftover-ask 처리 |
|---|---|
| `default` | 호스트에 묻는다 (`allow` / `deny` / `allow_always`) |
| `acceptEdits` | 트리 안 `Edit` / `Write` / `ApplyPatch`와, `.ravenclaw/MEMORY.md`·`USER.md`를 향한 `Memory`는 허용. 나머지 leftover는 계속 묻는다 |
| `plan` | mutating 툴 거절. `EnterPlanMode` / `ExitPlanMode`는 읽기 전용으로 취급 |
| `dontAsk` | leftover는 거절. 예외: 읽기 전용 툴(단 `Fetch`/`AskUser` 제외), 트리 안 `Edit`/`Write`/`ApplyPatch`. `ExitPlanMode`는 막을 수 있다 |

읽기 전용으로 보는 git 명령은 `status`, `log`, `diff`, `show`, `rev-parse`, `branch`다. 명령마다 무해한 옵션 목록이 있고, 줄여 쓴 옵션을 포함해 목록에 없는 옵션은 모두 묻는다(`--output`, `--ext-diff`, `--textconv`, `--no-index`, `-O` 등).

`dontAsk` ≠ bypass. 위험한 Bash, 트리 밖 쓰기, leftover `Fetch`/`AskUser`/`NotebookEdit`/`Agent`/플러그인은 거절된다. 헤드리스에서 Bash를 돌리려면 `.ravenclaw/permissions.json`에 allow rule을 심는다. 프로젝트를 신뢰해야 적용된다 (`raven trust`, CI에서는 `--trust-project`). prefix match다. `bun test`는 `bun test packages/core`도 허용한다.

`safetyCheck`는 `Edit`/`Write`/`ApplyPatch`에 대해 `.git/` 아래, `*.pem`, `~/.ssh/id_*`, `~/.bashrc` / `~/.zshrc`를 deny한다. 툴 execute 단계의 hard-deny는 `~/.ssh/id_*`, `$RAVENCLAW_HOME/state.db`, `/etc/shadow`다. `.env` 쓰기는 hard-deny가 아니라 leftover-ask다.

보호된 하네스 설정은 `.ravenclaw/permissions.json`, `.ravenclaw/hooks.json`, `.ravenclaw/lsp.json`과 `.ravenclaw/plugins/`, `.ravenclaw/agents/` 아래의 모든 파일이다. `Edit`/`Write`/`ApplyPatch`/`NotebookEdit`로 여기에 쓰는 작업은 자동 허용되지 않는다. 모드 승격, allow rule, hook `allow`가 모두 적용되지 않는다. 위치와 관계없이 모든 `.ravenclaw` 디렉터리에 적용하며, 심볼릭 링크를 따라가고 대소문자를 구분하지 않는다. `.ravenclaw/worktrees/<id>/` 안의 다른 파일은 일반 파일로 다룬다. 설정 파일이나 디렉터리 자체가 심볼릭 링크이면 그 대상도 보호한다. 이런 링크는 cwd, `projectCwd`, 해당 턴의 추가 디렉터리에서만 찾으며, 서브에이전트에는 추가 디렉터리가 전달되지 않는다. 그래서 그곳에서 링크된 `permissions.json`, `hooks.json`, `lsp.json`, `plugins/`, `agents/`의 대상을 원래 경로로 쓰면 일반 쓰기로 본다. `$RAVENCLAW_HOME`의 같은 이름과 `config.yaml`, `.env`, `trusted-projects.json`, `project-permissions.json`도 보호한다. `plugins/`와 `agents/` 안에 있는 심볼릭 링크의 대상도 보호하며, 디렉터리마다 항목을 1000개까지만 조회한다. `default`와 `acceptEdits`는 일회성 승인을 묻고, `plan`은 그대로 거절하며, `dontAsk`는 TUI를 포함해 항상 거절한다. `ApplyPatch`는 보호된 경로가 하나라도 있으면 전체를 보호 대상으로 본다.

**프로젝트 신뢰** (`packages/core/src/trust.ts`). 세션을 열 때 `ProjectTrust`(`{ root, trusted }`)를 한 번 정한다. CLI는 `finishOpenEngine`에서, SDK는 `trustProject`로 정한다. 이 값은 `SessionEngineOptions.projectTrust` → `Turn.projectTrust`로 전달되고 자식 에이전트가 물려받는다. 훅, 언어 서버, 플러그인, permission rule 로더는 이 값을 필수 인자로 받으며, 결정이 없는 턴은 신뢰하지 않는다. `projectRoot`는 파일만 읽어 git 루트를 찾고 git을 실행하지 않는다. 연결된 worktree는 메인 저장소와 서로를 가리킬 때만 그 저장소에 속한다. 무시한 항목은 `trust-notice.ts`가 알린다. 엔진은 첫 `submitMessage`에서 경고 `status`로 내보내고 TUI는 시작할 때 보여 준다. `git-guard.ts`의 `runGit`은 하네스가 사용자 저장소에서 git을 실행하는 유일한 경로다. 신뢰하지 않은 프로젝트에서는 훅, fsmonitor, 전송, 서브모듈을 끈다. 저장소의 모든 로컬 설정이 `HARMLESS` 목록에 있는 평범한 저장소가 아니면 참조 조회 외에는 거절한다. Bash 도구는 `core.hooksPath`가 있거나, 읽기 전용 명령이 절대 실행하지 않는 훅의 목록(`QUIET_HOOKS`)에 없는 훅이 있어도 묻고, 읽기 전용 git 명령마다 무해한 옵션 목록을 둔다. 거절은 깨끗한 상태가 아니라 알 수 없는 상태로 보고한다. `project-state.ts`는 `.ravenclaw` 아래에 쓰기 전에 매번 심볼릭 링크를 검사하며 파일을 고쳐 쓰지 않고 새 파일로 바꾸고, `safe-text.ts`는 알림과 질문에 들어가는 프로젝트의 이름을 이스케이프한다. `deny` 규칙, `AGENTS.md`/`CLAUDE.md`, 스킬, 에이전트는 신뢰와 관계없이 읽는다. 한계는 [SECURITY.md](SECURITY.md#project-trust)에 있다.

규칙 파일:

- 세션: `state.db`의 permission_rules
- 유저: `~/.ravenclaw/permissions.json`
- 프로젝트: `<cwd>/.ravenclaw/permissions.json`. `allow` 규칙은 신뢰한 프로젝트에서만 적용한다. 신뢰하지 않은 프로젝트에서 프로젝트 범위로 저장하는 "항상 허용"은 `$RAVENCLAW_HOME/project-permissions.json`에 프로젝트 루트별로 저장한다

훅 파일은 `~/.ravenclaw/hooks.json`과, 신뢰한 프로젝트의 `<cwd>/.ravenclaw/hooks.json`이다. 라이프사이클: `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `SessionStart`, `SessionEnd`, `Stop`. `--bare`는 훅과 MEMORY/USER 로드를 건너뛴다.

`/add-dir` 슬래시는 notice-only다. 루트를 추가하지 않는다. 실제 추가는 `AddDir` 툴 또는 `--add-dir`다. `/team-onboarding`(`/onboard`)은 고정 프롬프트와 `scanTeamOnboarding` JSON이다. `/interview`는 `INTERVIEW_PROMPT`를 넣는다. 둘 다 두 번째 루프가 아니다.

---

## Tools

루트 에이전트의 선언적 이름은 `packages/core/src/agent/root.ts`의 `rootAgent.toolNames`다.

```
Read Grep Glob ListDir ReadSubtree
Edit Write ApplyPatch NotebookEdit
Bash Skill Fetch WebSearch
TodoWrite TaskOutput TaskStop TaskSteer
AskUser SessionSearch Memory SetOutput
AddDir ToolSearch ToolCall LSP
EnterWorktree ExitWorktree
CronCreate CronList CronDelete CronSetEnabled
Agent EnterPlanMode ExitPlanMode
```

CLI `createRootTools` (`packages/cli/src/engine.ts`)가 실제로 조립하는 정적 루트 풀은 다음과 같다. `Fetch`/`WebSearch`는 `tools.network === true`가 아니면 와이어에 바로 올리지 않는다.

| 툴 | 역할 |
|---|---|
| `Read` `Grep` `Glob` `ListDir` `ReadSubtree` | 읽기. `.ipynb`는 셀로 보여 준다. Grep/Glob와 Read/ListDir/ReadSubtree는 Bash와 같은 `TerminalBackend`를 공유한다. docker(+image)면 Grep/Glob는 컨테이너에서 `backend.exec` 한 번(POSIX walker); Read/ListDir/ReadSubtree는 호스트 jail 후 WorkspaceFs 메서드당 exec 한 번. 실패는 `Grep failed:` / `Glob failed:` / `Read failed:` / `ListDir failed:` / `ReadSubtree failed:`(호스트 fallback 없음). 턴 abort는 `AbortError` / `ABORTED_TEXT`. omit/local/이미지 없는 docker는 호스트 `rg`/walk / 호스트 WorkspaceFs jail |
| `Edit` `Write` `ApplyPatch` | 쓰기. Bash와 같은 `TerminalBackend`. docker(+image)면 호스트 jail 후 WorkspaceFs 메서드당 exec 한 번; 실패는 `Edit failed:` / `Write failed:` / `ApplyPatch failed:`. 턴 abort는 `AbortError` / `ABORTED_TEXT`. omit/local/이미지 없는 docker는 호스트 WorkspaceFs jail. `Edit`는 CRLF/indent를 견딘다. 트리 안 `ApplyPatch`는 `acceptEdits`/`dontAsk`에서 승격. FileHistory snapshot은 호스트 |
| `NotebookEdit` | leftover-ask. `acceptEdits`/`dontAsk`가 승격하지 않는다. 모든 백엔드에서 cwd jail (`NotebookEdit failed: outside workspace`). docker(+image)면 `cat` 다음 `tee`+stdin 두 번 `backend.exec`; 실패는 `NotebookEdit failed:`(호스트 `writeFileSync` 없음). 턴 abort는 `AbortError` / `ABORTED_TEXT`. omit/local/이미지 없는 docker는 호스트 I/O(jail 후). SDK `createRootTools`에는 없다 |
| `Bash` | `bash -c`. 읽기 전용으로 확인되는 `ls`/`echo`/`pwd`/`git status` 등은 allow. 여러 줄 명령, 작업 디렉터리 밖 경로를 읽는 `cat`/`ls` 등, 목록 조회가 아닌 `git branch`를 포함한 그 외 leftover-ask. `run_in_background`면 `TaskOutput`/`TaskStop` |
| `Skill` | 스킬 본문 또는 스킬 디렉터리 파일을 로드. `allowed-tools`는 턴 풀을 줄인다 |
| `TodoWrite` | 세션 체크리스트 |
| `TaskOutput` `TaskStop` | 백그라운드 Bash/Agent |
| `TaskSteer` | **라이브 Agent에만.** Bash이거나 아직 시작하지 않았거나 끝난 태스크는 실패. 툴을 재실행하지 않고 child의 다음 툴 라운드 뒤에 user 행으로 추가 |
| `AskUser` | 객관식. leftover-ask. `dontAsk`에서는 거절 |
| `SetOutput` | 자식 structured 출력 |
| `AddDir` | 세션 permission root 추가 |
| `SessionSearch` | FTS5 |
| `Memory` | leftover-ask. SDK에 있다. docker(+image)이고 파일이 `turn.cwd` 안이면 WorkspaceFs exec (`stat`/`readFile`, `mkdir`, `tee`+stdin); 실패는 `Memory failed:`(호스트 `writeFileSync` 없음). `projectCwd`가 cwd 밖인 docker는 `Memory failed: outside workspace`, exec 없음. omit/local/이미지 없는 docker는 호스트 `node:fs`(`projectCwd` 사이드카 포함). 턴 abort는 `AbortError` / `ABORTED_TEXT`. FileHistory snapshot 없음 |
| `LSP` | hover/definition/references/implementation/typeDefinition/diagnostic. 신뢰한 프로젝트에 `.ravenclaw/lsp.json`이 있을 때만 `isEnabled` |
| `EnterWorktree` `ExitWorktree` | 세션 git worktree. cwd는 persist. dirty worktree는 **report-only**. `remove`는 dirty이거나, 현재 커밋이나 세션 shadow 브랜치의 커밋(다른 것을 checkout한 상태 포함)이 다른 브랜치·원격 브랜치·태그에 없거나(job auto-commit 포함, 메시지에 커밋을 표시), 안에 등록된 다른 worktree가 있거나, 확인이 실패하면 `discard_changes` 없이는 실패하고, 강제 삭제하지 않는다. reset·amend·rebase·checkout으로 두고 떠난 커밋은 막지 않고 `refs/raven/saved/<세션 id>/<n>`에 저장해 결과에 표시한다. `discard_changes`는 아무것도 저장하지 않으며, 안쪽 worktree에 커밋되지 않은 변경이나 다른 곳에 없는 커밋이 있으면 여전히 거절한다 |
| `CronCreate` `CronList` `CronDelete` `CronSetEnabled` | 루트만. 자식에게는 nesting deny |
| `EnterPlanMode` `ExitPlanMode` | `.ravenclaw/plan.md` |
| `Agent` | `createSessionTools`가 루트 뒤에 붙인다 |
| `ToolSearch` `ToolCall` | deferred 카탈로그(네트워크, MCP)를 연다 |
| `StructuredOutput` | `--json-schema`가 있을 때만 풀에 들어간다. 스키마 루트에 `type`이 없으면 `object`를 넣고, 다른 타입이면 시작할 때 거부한다. complete 전에 호출해야 한다 |
| `ListMcpResources` `ReadMcpResource` | MCP가 붙어 있을 때. deferred unlock |

트리에는 있지만 **기본 prefix가 아닌** 툴:

- `TaskCreate` `TaskGet` `TaskUpdate` `TaskList` — `.ravenclaw/tasks.json` durable 태스크 (`packages/core/src/tools/task-v2.ts`)
- `Sleep` — abort 가능한 대기, 최대 60초
- `ThinkDeeply` — 생각만 기록, 파일 없음
- `SuggestFollowups` — 후속 프롬프트

이 네 계열은 `createRootTools` / `rootAgent.toolNames`에 없다. `exec.test.ts`가 prefix에 없음을 고정한다.

`Fetch`는 https만, SSRF 가드(localhost / private / link-local / file / http 거절), 10초, 100k자. leftover-ask다. `WebSearch`는 `BRAVE_API_KEY` 또는 `SERPER_API_KEY`가 있을 때.

자식에게 넘기지 않는 이름 (`NESTING_DENIED`): `Agent`, `EnterPlanMode`, `ExitPlanMode`, cron 4종, `AskUser`, `SetOutput`, `EnterWorktree`, `ExitWorktree`, `AddDir`, `TaskSteer`.

---

## Agents

루트 `Agent` 툴이 스폰한다. 카탈로그는 `packages/core/src/agent/catalog.ts`다.

| id | 툴 | 비고 |
|---|---|---|
| `general` | `Read` `Grep` `Glob` `ListDir` `Edit` `Write` `ApplyPatch` `Bash` `Skill` | 기본 중첩 워커. 부모 시스템 프롬프트 상속. `maxRounds` 30 |
| `file-finder` | `Read` `Grep` `Glob` | 경로만. 셸/편집 없음. `maxRounds` 8 |
| `command-runner` | `Read` `Bash` | 명령 하나. `maxRounds` 2 |
| `reviewer` | 없음 | 같은 모델, 부모 히스토리. `maxRounds` 4 |
| `researcher-web` | `WebSearch` `Fetch` | 최소 3페이지. `maxRounds` 12 |

디스크 에이전트는 `<project>/.ravenclaw/agents/*.md`와 `~/.ravenclaw/agents`다(`packages/core/src/agent/load.ts`). frontmatter `name`이 id이고, `allowed-tools`(없으면 `Read, Grep, Glob`), 본문이 `systemPrompt`다. 선택 frontmatter `model`과 `maxRounds`(양의 정수)를 받으며, `maxRounds`가 없으면 자식은 `childMaxRounds` 상한까지 돈다. 같은 id면 빌트인이 이긴다. `--agent <id>`는 세션을 그 정의의 툴로 시작한다.

`Agent` 입력은 `prompt`가 필수다. `agents[]`로 병렬, `run_in_background`, `isolation: worktree`를 지원한다. `createAgentTool`은 `packages/core/src/orchestration/agent-tool.ts`에 있고 `tools/agent.ts`는 re-export shim이다. `agents[]`는 공유 동시성 예산(아래 Spawn graph) 안에서 자식을 병렬로 돌리며 백그라운드로 보낼 수 없다. worktree(`prepareChildWorktree`, `packages/core/src/orchestration/worktree.ts`)는 `.ravenclaw/worktrees/<childSessionId>`에 detached로 만든다. cleanup이 dirty를 보면 경로를 남기고 `dirty: true`로 보고한다. clean이면 제거하되 커밋을 먼저 보존한다. 현재 tip이 작업물이다. 남는 브랜치·원격 브랜치·태그에 없으면 `raven/child-<짧은 세션 id>` 브랜치(이미 있으면 `-2`, `-3`)를 만들거나 쌓인 자식의 shadow 브랜치를 남기고, 보고의 `commits`에 `branch`, `count`, `head`, `merge` 명령을 담는다. HEAD reflog가 가리켰던 나머지 커밋(reset, amend, rebase, 다른 checkout으로 떠난 것) 중 어디에도 없는 것은 `refs/raven/saved/<세션 id>/<n>`에 저장하고, 병합 명령 없이 확인 명령과 함께 `leftBehind`로 보고한다. shadow 브랜치는 혼자만 가진 커밋이 없으면 삭제한다. git 확인이 실패하거나, ref를 쓸 수 없거나, 안에 등록된 다른 worktree가 있으면 worktree를 남기고 `note`에 이유를 적는다. 자식이 `PersistError`로 끝나면 오류 문구에 남긴 브랜치를 적는다. 자식 결과는 32k자로 자른다. 자식 라운드 수는 `min(childMaxRounds, definition.maxRounds)`다. config `childMaxRounds`(기본 30)가 상한이고, 카탈로그나 디스크 정의의 `maxRounds`가 더 낮으면 그 값을 쓴다.

자식 모델: `resolveChildModel` = `definition.model ?? turn.specialistModel ?? opts.specialistModel ?? turn.model` (included는 부모 모델로 고정). `specialistModel`은 `config.specialistModel`에서 `createAgentTool` opts로 들어온다(`CompactPolicy`가 아니다). `opts.modelResolver`가 있으면 자식의 provider와 profile은 모두 `resolve(childModel)`에서 온다. `ok:false`면 자식 세션을 만들기 전에 `Agent failed: <error>`를 반환한다. 없으면 자식은 부모 provider를 유지하고 `resolveProfile`을 쓴다.

자식 세션은 부모 `state.db`에 `parent_session_id`로 붙는다. `raven rm`은 자식까지 한 트랜잭션으로 지운다. 세션, 조상, 자손 중 하나라도 만료되지 않은 락이 있으면 `SessionLockError`로 거부한다.

### Spawn graph

- **Edges.** 호출은 *호출한* 에이전트의 `spawnableAgents`에 있는 id만 스폰할 수 있다. 루트는 `rootAgent.spawnableAgents`에 모든 디스크 에이전트 id를 더해 쓴다. 자식은 자기 정의의 목록을 쓰고, `subagent`를 생략하면 `general`로 보고 같은 방식으로 검사한다. 벗어나면 `Subagent '<id>' is not spawnable`를 반환한다. 빌트인 카탈로그 정의는 `spawnableAgents: []`이므로 기본적으로 자식은 스폰하지 못한다.
- **Caller on the turn.** `Turn.agentId` / `Turn.agentDepth`(미설정 = 루트, depth 0). 자식 엔진은 자기 턴을 만들기 때문에 Agent 툴이 `cwd`/`projectCwd`를 찍는 것과 같은 `bindChildTurnFields` 래퍼로 두 값을 모든 자식 턴에 찍는다.
- **Depth.** config `maxAgentDepth`(1 이상의 정수, 그 외 값은 무시; 기본 2): 루트(0)는 depth 1을, depth 1은 depth 2를 스폰하고, depth 2는 스폰하지 못한다. `Agent`는 `NESTING_DENIED`에 그대로 남는다. 자식 pool은 자식 정의의 `spawnableAgents`가 비어 있지 않고 depth가 `maxAgentDepth` 미만일 때만(`canSpawnNested`) 루트의 Agent 툴 인스턴스를 받는다. 툴도 상한에서의 호출을 거절한다: `Agent failed: max agent depth <n> reached`.
- **Background is root-only.** 중첩 자식의 task registry와 mailbox는 자식과 함께 끝나므로, depth > 0에서 `run_in_background`(단일 호출이든 `agents[]` 항목이든)는 예산 슬롯을 잡기 전에 거절한다: `Agent failed: background agents are root-only`.
- **Budget.** Agent 툴 인스턴스당 살아 있는 자식 카운터 하나, 즉 루트 트리당 하나다(중첩 자식은 같은 인스턴스를 받고 별도 세션은 공유하지 않는다). foreground 단일 호출은 슬롯 1개, `agents[]`는 슬롯을 미리 전부 예약하고, 백그라운드 에이전트는 끝날 때까지 슬롯 1개를 잡는다. 중첩 자식도 센다. 상한 `MAX_PARALLEL_CHILDREN`(6). 초과하면 `Agent failed: at most 6 concurrent agents (N running)`이고 N은 거절된 예약 이전의 개수다. 슬롯은 `finally`에서 반환한다.
- **Output.** `outputMode: 'last_message'`는 마지막 assistant 텍스트를 반환하고, `'all_messages'`는 자식이 쓴 모든 assistant 텍스트(복사된 히스토리 서두 제외)를 빈 줄로 이어 붙인다. 둘 다 `CHILD_RESULT_CHAR_BOUND`로 자르며 `SetOutput`이 여전히 우선한다.
- **Compact.** `compactContext`(부분 `CompactPolicy`)는 그 자식 엔진에서 부모 정책 위에 덮어쓴다: `{ ...parentCompact, ...definition.compactContext }`.
- **Disk frontmatter.** `spawnable-agents`(쉼표/공백 목록 또는 YAML 배열, `allowed-tools`와 같은 파서)가 `spawnableAgents`를 정한다. 비어 있지 않은 edge는 `toolNames`에 `Agent`를 암묵적으로 추가한다.

---

## Skills

로드 순서(나중이 이긴다): **builtin → user → project**.

| 출처 | 경로 |
|---|---|
| Builtin | `packages/core/src/skills/builtin/<name>/SKILL.md` |
| User | `~/.ravenclaw/skills/<name>/SKILL.md` |
| Project | `<cwd>/.ravenclaw/skills/<name>/SKILL.md` |

frontmatter는 `name`, `description`, 선택적 `allowed-tools`다. `allowed-tools`는 나머지 턴 동안 라이브 풀과 교집합한다. 비활성 이름은 `~/.ravenclaw/skills-disabled.json`이다.

builtin 12개. `gamedev`는 vendor한 Apache-2.0 팩이다(라우터 하나 뒤의 카탈로그 스킬 74개). `cursor-pack`은 vendor한 MIT 팩이다(워크플로, 원칙, MCP 맵). 라우터 하나 뒤이며 marketplace가 아니다. `game-design`은 코드 전에 한 페이지를 쓰는 원래 RavenClaw 문장이다. `team-design`은 프로젝트 에이전트와 스킬을 `.ravenclaw/` 아래에 설계하는 원래 RavenClaw 문장이다. 나머지 8개는 원래 RavenClaw 문장이다. 공식 19-skill 세트는 여전히 복사하지 않는다.

| 이름 | 용도 |
|---|---|
| `review` | 최근 편집의 읽기 전용 리뷰 |
| `test` | 변경을 덮는 가장 작은 테스트 |
| `commit` | diff에서 conventional commit. push하지 않음 |
| `debug` | 재현 → 가설 → 최소 수정 |
| `tdd` | red-green-refactor |
| `plan` | 편집 전 계획 |
| `frontend-design` | UI를 만들거나 고치기 전에 미학 하나를 고른다 |
| `mcp-builder` | 이 CLI가 로드할 로컬 MCP 서버를 작성한다. 검증은 `raven mcp tools` |
| `gamedev` | 게임 개발 라우터. 카탈로그 74개는 이 스킬 뒤에 있다 |
| `game-design` | 코드 전에 게임 한 페이지. 루프, 기둥, 스코프 |
| `team-design` | 프로젝트 에이전트와 스킬을 `.ravenclaw/` 아래에 설계한다 |
| `cursor-pack` | vendor한 MIT 팩. 워크플로, 원칙, MCP 맵을 라우터 하나 뒤에 둔다 |

`mcp-builder`는 세션 안 `/mcp` + `/reload`로 새 서버가 뜬다고 말하지 않는다. `/mcp`는 `config.yaml`에 적힌 서버 목록만 보여 준다. `/reload`는 시스템 파트(스킬, 메모리)를 다시 만들고 공지는 `skills reloaded`다. MCP 프로세스를 다시 spawn하지 않는다. 새 서버를 확인하려면 프로세스를 재시작하거나 `raven mcp tools`로 spawn/list한다.

`/learn`은 현재 세션에서 스킬을 쓰라고 모델에게 시킨다. `/skill:<name>`은 `Skill` 툴을 부르라는 user 턴을 넣는다.

---

## Prompt / memory

시스템 프롬프트는 세 tier다 (`packages/core/src/prompt/builder.ts`).

| tier | 내용 | cache |
|---|---|---|
| `stable` | 에이전트 정체성과 네 permission 모드의 의미 | breakpoint |
| `context` | 프로젝트 파일, 파일 트리, memory snapshot, git snapshot, coding posture | breakpoint |
| `volatile` | cwd, 현재 모드, locale, effort, 스킬 인덱스(이름 + 설명 60자) | 없음 |

Anthropic 어댑터는 breakpoint를 `cache_control`로 보내고, 마지막 메시지와 그 앞 user 메시지의 마지막 블록에도 표시한다. 합이 4개를 넘으면 앞쪽 시스템 breakpoint를 뺀다.

캐시된 프롬프트는 prefix라서, 요청은 앞 요청이 보낸 내용을 그대로 반복해야 한다. compact(결과 비우기 포함), overflow 복구, `/rewind`, `/clear`, `/branch`, 그리고 모델·툴·시스템 프롬프트 변경만 이를 깰 수 있다. `/mode`는 `volatile` 파트를 바꾼다. 재개한 세션도 다를 수 있다. 시스템 프롬프트를 다시 만들고 원래 결과를 불러오며, 저장하지 않은 reminder와 중단된 응답의 텍스트는 없다. wire contract 테스트(`packages/sdk/src/wire-contract-prefix.ts`)가 이 규칙을 검사한다.

프로젝트 파일은 `AGENTS.md` / `RAVEN.md` / `CLAUDE.md`, `.ravenclaw/RAVEN.md`, `RAVEN.local.md`, `AGENTS.local.md`, `.ravenclaw/rules/*`다 (`packages/core/src/prompt/project-files.ts`). 파일당 40k, 합 60k. `@path` include를 펼친다. vendor 프롬프트를 쓰지 않는다. 읽기만 한다. `config.yaml` `instructionFiles` (`claude` | `agents-fallback` | `both`, 기본 `both`)가 `AGENTS.md` / `AGENTS.local.md`와 `CLAUDE.md`를 고른다. `agents-fallback`은 디렉터리마다 적용한다. `RAVEN.md`와 rules는 항상 읽는다. `/config instructions`가 모드를 저장한다.

memory snapshot (`packages/core/src/prompt/memory.ts`):

- 파일당 `MEMORY_FILE_CHAR_CAP = 8_000`
- 합 `MEMORY_TOTAL_CHAR_CAP = 16_000`
- 순서: `~/.ravenclaw/USER.md`, `~/.ravenclaw/MEMORY.md`, `<cwd>/USER.md`, `<cwd>/MEMORY.md`, `<cwd>/.ravenclaw/USER.md`, `<cwd>/.ravenclaw/MEMORY.md`

git snapshot은 `branch` / `HEAD` / `dirty`를 텍스트로 넣는다. dirty는 보고만 한다. 커밋하거나 되돌리지 않는다.

`--bare`는 memory와 파일 훅, 라이프사이클 훅을 건너뛴다. `--effort`는 volatile에 `thinking effort:` 한 줄을 넣는다. `/effort`는 persist하지 않는다.

TUI 트랜스크립트 창은 `TRANSCRIPT_WINDOW = 200`이다. compact의 `protectLastMessages` 기본값은 20이다.

---

## Compact

정책 기본값 (`packages/core/src/compact/policy.ts`):

- `enabled: true`
- `autoCompactBuffer: 13_000`
- `blockingBufferWhenManual: 3_000`
- `protectLastMessages: 20`
- 복원 파일 5개 / 파일당 5k / 합 50k
- 복원 스킬 파일당 5k / 합 25k
- 연속 실패 3회면 compact를 멈추고, hard limit에 이르면 한 번만 더 시도한다. 대화를 줄이지 못한 압축도 실패로 센다(다시 쓰기만 하는 할 일·계획 노트는 줄어든 양에 넣지 않는다. 턴을 계속할지는 전체 크기로 판단한다)
- config의 `compact.llmSummarize` 기본은 true. 코드 default policy의 `llmSummarize`는 false이고, CLI가 config로 덮어쓴다
- cache expiry 1시간, 최소 2k 토큰이면 compact

compact가 켜져 있으면 라운드 전 `maybeCompact`가 매번 tool-result budget을 적용한다. 100k자를 넘는 결과는 처음 보내기 전에 미리보기로 줄인다. 자체 한도가 있는 Read와 디스크에 저장된 결과는 제외한다. 툴이 스스로 자르고 붙인 안내문은 길이에 넣지 않는다. 임계 아래에서는 그 밖에 아무것도 바꾸지 않는다. 이미 보낸 메시지가 같아야 provider의 prompt cache가 유지되기 때문이다. 임계를 넘으면 먼저 microcompact(보호 꼬리 밖의 `Read`/`Grep`/`Glob`/`Bash`/`Agent` 결과를 stub)를 하고, provider가 보고한 크기에서 비운 만큼을 뺀다(실패 한도에서는 빼지 않는다). 그래도 임계를 넘으면 중간을 요약하고 `runAutocompact`가 요약을 남긴 꼬리 앞에 잇는다. 옛 행은 active로 남지만 현재 경로에서 빠진다. 요약은 user 행으로 맨 앞에 들어가며(`summary` 표시가 있어 프롬프트로 세지 않는다), 남긴 꼬리가 user 행으로 시작하면 짧은 assistant 행이 뒤따른다. 이전 요약은 8,000자까지 다음 요약에 들어간다. 넘으면 오래된 툴 줄을 먼저 버리고, 그다음 나머지의 가운데를 자른다. 자를 때 surrogate pair를 나누지 않는다(`cut-text.ts`). 남긴 꼬리에 프롬프트가 없으면 요약 행이 마지막 프롬프트를 원문 그대로(`prompt` 블록, 최대 20,000자, 작은 컨텍스트에서는 더 적게, 잘리면 안내 포함) 그 턴의 이후 compact에도 계속 가진다. `maybeCompact`, reactive compact, `/compact`는 모두 `compactTranscript`(`compact/prune.ts`)를 쓴다. `protectLastMessages`가 모든 행을 덮거나 남긴 행의 추정치가 hard limit를 넘으면 `/compact`, provider overflow, hard limit의 `maybeCompact`는 행의 약 1/3만 남긴다. 자를 것이 프롬프트와 요약뿐이면 하지 않는다. 행이 12개 이상이면 추정치가 들어맞을 때까지 더 줄인다. 남길 첫 행이 다른 가지에도 속하면 스토어가 compact를 거절한다(`SHARED_WITH_BRANCH`). `/compact`는 `compactNow`로 같은 경로를 탄다. `liveTurn !== null`이면 한 슬롯 플래그만 세우고, `liveTurn`이 null이 된 뒤에 돌린다 (라이브 transcript를 splice하지 않음).

할 일, 계획, 최근 파일, 스킬은 맨 끝에 user 행 하나로 복원한다(`midTurn: 'hint'`, `restored: true`). 이 행은 splice 다음에 따로 저장한다. 저장에 실패하거나 결과를 기다리는 tool 호출이 있으면 노트 없이 압축만 유지한다. 다음 압축은 옛 노트 행을 경로에서 빼고(`dropIds`) 새로 쓴다. 파일과 스킬 노트는 같은 한도 안에서 이어 간다. 단, 남은 대화에 같은 대상의 더 새로운 Read나 Skill이 있거나, 파일의 mtime이 Read 때와 다르거나(기록이 없어도), 현재 규칙이 그 파일의 Read를 거부하거나, 스킬이 비활성화되었거나 없어졌으면 버린다. 새 Read도 그 뒤에 파일이 바뀌었으면 복원하지 않는다. 실패한 호출은 무시하고, `offset`이나 `limit`을 쓴 Read는 바뀌지 않은 파일의 전체 사본을 대신하지 않는다. 검색과 `listBranchNodes`는 이 행을 제외한다. 꼬리는 `selectCompactSpan`이 고르며, 스토어의 현재 경로에 있는 행에서 시작한다. 그래서 저장된 적 없는 행 때문에 splice가 실패하지 않는다.

`maybeCompact`를 멈춘 오류는 `level: 'warning'`인 `status` 이벤트로 알린다. 같은 메시지는 턴마다 한 번만 낸다. 턴 도중 큐에 넣은 `/compact`가 실패하면 턴이 끝난 뒤 같은 방식으로 알리고, 턴의 종료 이유는 바뀌지 않는다.

압축 기준은 `contextWindow - reserveOutputTokens - autoCompactBuffer`이고, 최소한 `contextWindow - reserveOutputTokens`의 절반이다(이 하한은 hard limit을 넘지 않는다). 이 기준을 마지막으로 보고된 사용량과 추정치 중 큰 값과 비교한다. 서버가 사용량을 보고하지 않으면 추정치만으로 판단한다. hard limit 도달 여부는 마지막 압축 이후 보고된 사용량으로 판단하고, 그런 보고가 없을 때만 추정치로 판단한다. compact가 꺼져 있으면 한도에서 턴이 `context_full`로 끝난다. 압축해도 대화가 줄지 않을 때, 사용량이 보고되었다면 요청을 그대로 보낸다. provider가 받아들일 수 있고, 초과 오류에는 별도의 복구가 있기 때문이다. 보고가 없으면 턴이 `context_full`로 끝난다.

압축 후에는 그 뒤에 보고된 사용량만 센다. 한도에 근접하지 않았다면 새 메시지가 압축 기준의 20%(최소 1,024 추정 토큰)까지 쌓이기를 기다린다. 모델이 413을 반환하면 자동 압축 여부와 무관하게 해당 요청에서 한 번 압축 후 재시도한다.

---

## Sessions

SQLite WAL, `$RAVENCLAW_HOME/state.db`. `PRAGMA journal_mode = WAL`, `busy_timeout = 5000`, `foreign_keys = ON` (`packages/core/src/session/sqlite-store.ts`). Schema version **11**:

| version | SQL | 내용 |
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
| 11 | `011_pending_reset_sha.sql` | `sessions.pending_reset_sha` (`job_json.pendingResetSha`에서 복사, dual-write) |

`applyAskAnswer(callId, allow|deny|allow_always|ignored)`는 `submitMessage`가 아닌 유일한 호스트 진입점이다. parked leftover-ask를 pair하고 모델 턴을 시작하지 않는다. parked `'ignored'`는 `IGNORED_TEXT`로 pair한 뒤 drop하며 실행하지 않고, 여전히 턴을 시작하지 않는다. **새 사용자 메시지**가 dismiss-on-message 트리거다. 알 수 없는 answer는 `'unmatched'`이고 실행하지 않는다. `resumeSession`은 pending `callId`를 paired-for-resume으로 취급한다.

`loadSession(id)`는 쓰지 않는다. active 메시지를 읽고 돌려줄 사본에만 `repairRoleAlternation`을 돌린다. 그래서 다른 프로세스가 실행 중인 툴의 결과를 가리지 않는다. `loadSession(id, { lockHolderId })`는 경로 끝의 incomplete 툴 행을 읽기와 같은 트랜잭션에서 저장하고, 그 holder가 락을 갖고 있지 않으면 `SessionLockError`를 던진다. `loadMessages`는 짝을 고치지 않고 저장된 메시지를 그대로 돌려준다. onboarding scan이 쓴다.

메시지 persist API:

- `persistUser` — API 호출 전
- `persistToolCalls` — execute 전. 같은 행에 `persistAssistant`를 또 부르지 않는다
- `persistToolResults` — 실행 후, 또는 incomplete/aborted pair
- `persistAssistant` — 툴이 없는 텍스트 완료만

세션 락은 한 id에 writer 하나다. 다른 holder가 잡고 있으면 `SessionLockError`다. Discord/Slack/serve는 이 메시지로 채널에 충돌을 알린다.

FTS5는 `raven search` / `/search` / `SessionSearch`가 쓴다. compact로 비활성화된 행은 검색에서 빠진다.

**Rewind vs undo:** `/undo`는 닫힌 마지막 generation의 `fileHistory.undo()`만이다. 에이전트의 마지막 쓰기 이후 내용이 달라진 파일은 건드리지 않고 이름을 알린다. docker(+image)이고 FileHistory가 그 백엔드로 inject되면 `/undo`와 no-job `/rewind`의 restore/remove는 컨테이너다. 스냅샷 백업은 호스트 `$RAVENCLAW_HOME`. `/rewind`는 세션에 따라 갈린다. job 기록이 있으면 `rewindToCheckpoint`(커밋되지 않은 변경과 버려질 커밋을 `refs/raven/rewind/`에 저장, compact `rewind` persist, `job.pendingResetSha` 기록, 그 다음 worktree에서 `git reset --hard`, `session.todos` 복원, flag clear, 프로젝트 `.ravenclaw/todo.json` 재투영; mid-reset crash는 construct / 다음 `submitMessage` / `rewindLast` / host `/diff`의 `maybeFinishRewindReset`이 끝냄), 없으면 드롭된 턴의 file-history undo + 마지막 user 턴 drop + compact `rewind` 경계 + 남은 assistant `todoSnapshot`으로 `session.todos` 복원(`todo.json` 재투영; 스탬프 없는 예전 assistant는 그대로). 둘 다 라이브 턴/열린 generation이면 `a turn is in progress`로 거절한다.

---

## Providers + 모델 카탈로그

Provider 포트는 `packages/core/src/types.ts`의 `Provider`다. `stream(req, signal)`이 `text_delta` / `thinking_delta` / `tool_call` / `usage` / `stop`을 낸다.

구현 (`packages/providers/src/registry.ts`의 `createProvider`):

| kind | 클래스 | 기본 base |
|---|---|---|
| `anthropic` | `AnthropicMessagesProvider` | Anthropic Messages |
| `openai_compat` | `OpenAICompatProvider` | `OPENAI_BASE_URL` 또는 OpenAI |
| `ollama` | `OpenAICompatProvider` (`id: ollama`) | `http://127.0.0.1:11434/v1`, 모델 `llama3.2` |
| `vllm` | `OpenAICompatProvider` (`id: vllm`) | `http://127.0.0.1:8000/v1`, 모델 `local-model` |
| `orcarouter` | `OpenAICompatProvider` (`id: orcarouter`) | `https://api.orcarouter.ai/v1`, 모델 `orcarouter/auto`. 호스트가 `api.orcarouter.ai`일 때만 `HTTP-Referer`와 `X-Title: RavenClaw` |
| `openai_responses` | `OpenAIResponsesProvider` | Responses API. `createProvider`가 테스트/내부용으로 만들 수 있다. `--provider` / `config.yaml` `provider:` 값은 아니다. |
| `included` | included gateway | `included.gatewayUrl`. CLI만 |

`TokenUsage.input`은 모든 provider에서 캐시된 토큰을 뺀 값이다. 프롬프트 전체 크기는 `input + cacheRead + cacheWrite`(`promptTokens`)이다. Chat Completions 요청은 `stream_options: { include_usage: true }`를 보낸다. 서버가 이 필드를 400이나 422로 거부하면 필드를 빼고 한 번 다시 보내며, 그 provider 인스턴스는 이후 이 필드를 보내지 않는다. 출력 한도는 `api.openai.com`에는 `max_completion_tokens`로, 다른 서버에는 `max_tokens`로 보낸다. 400이나 422 오류가 그 필드를 모르거나 지원하지 않는다고 하거나 다른 이름을 언급하면 다른 이름으로 한 번 다시 보내고, 성공하면 그 인스턴스는 그 이름을 계속 쓴다. 값이 너무 크다는 오류에는 다시 보내지 않는다. 다시 보낸 요청도 400이나 422면 첫 오류를 알린다.

`--model`과 `config.yaml`의 `model:`은 provider에 그대로 간다. 원격 카탈로그로 rewrite하지 않는다. 역할 `default` / `strong` / `fast`는 코드의 `defaultModelId`에만 있다. config 키가 아니다.

`packages/core/src/cost/models.ts`의 2026-09 스냅샷:

| family | default | strong | fast |
|---|---|---|---|
| anthropic | `claude-sonnet-5` | `claude-opus-5` | `claude-haiku-4-5` |
| openai | `gpt-5.6-terra` | `gpt-6-astra` | `gpt-5.6-luna` |

빌트인 행(윈도우 / thinking):

| API id | family | context | thinking |
|---|---|---|---|
| `claude-sonnet-5` | Anthropic | 1M | yes |
| `claude-opus-5` | Anthropic | 1M | yes |
| `claude-fable-5-1` | Anthropic | 1M | yes |
| `claude-haiku-4-5` | Anthropic | 200k | yes |
| `gpt-5.6-terra` | OpenAI | 1.05M | no |
| `gpt-5.6-sol` (`gpt-5.6`) | OpenAI | 1.05M | no |
| `gpt-6-astra` | OpenAI | 1.05M | no |
| `gpt-5.6-luna` | OpenAI | 1.05M | no |

`gpt-5.6`과 `openai/gpt-5.6`은 `gpt-5.6-sol`로 alias된다. vendor prefix와 dated Haiku id도 같은 프로필로  mo인다. 알 수 없는 id는 `conservativeProfile`: 32k 윈도우, $0, thinking 없음. `contextWindow`와 `prices:`로 코드 변경 없이 덮을 수 있다.

`defaultConfig()`, `defaultModelForProvider()`, Responses fallback은 모두 `defaultModelId`를 부른다. 스냅샷 문자열을 다른 패키지에 복제하지 않는다. 런타임에 vendor `/models`를 긁지 않는다.

`/model <id>` → `runtime.modelResolver.resolve(id)`(`packages/core/src/model/resolve.ts`; 엔진마다 resolver 하나, BYOK 팩토리 `byokProviderFactory`는 `@ravenclaw/providers`) → `setModel(profile, provider)`. `ok:false`(예: `included`에서 kind를 넘는 전환, 키 없음)면 알림은 `model <id>: <error>`이고 아무것도 바뀌지 않는다. 라이브 in-flight `queryLoop`는 바뀌지 않는다.

---

## MCP

stdio, streamable HTTP, SSE. `config.yaml`의 `mcp.servers[]`다.

- stdio 프레이밍은 MCP 표준이다. stdin/stdout 한 줄에 UTF-8 JSON-RPC 메시지 하나. JSON이 아닌 줄은 무시하고, 64 MB가 넘는 줄을 보낸 서버는 끝낸다. stderr는 로그용이다. LSP식 `Content-Length` 헤더로 되돌아가는 폴백은 없다. 그것만 쓰는 서버는 표준 MCP 서버가 아니며 시간 초과된다. LSP 클라이언트는 자기 프레이밍(`packages/core/src/lsp/framing.ts`)을 유지한다.
- 서버는 동시에 시작한다. 모든 transport에서 `initialize`(`notifications/initialized` 포함)와 `tools/list`(모든 페이지)에 각각 30초 제한이 있다. `ListMcpResources`가 부르는 `resources/list`도 같다. 브라우저 OAuth 로그인은 이 시간이 시작되기 전에 한다.
- 시간 초과, 종료, 실패한 서버는 건너뛰고 프로세스를 끝낸다. 이유는 `mcpErrors`에 남고 부팅은 계속한다. `refresh()`는 시작하지 못한 서버를 모두 합쳐 3번까지 시도한다. 두 번째는 다음 refresh에서, 마지막은 60초 이상 지난 뒤다. 성공할 때까지 이유는 그대로 남는다. 최대 2.5초 기다리고, 마지막 시도가 시간 초과된 서버는 기다리지 않는다. `/resume`은 새 풀을 만들어 처음부터 다시 시작한다.
- stdio 서버는 각자 프로세스 그룹의 리더다(`packages/cli/src/mcp-process.ts`). 끝낼 때는 stdin을 닫고, 그룹 전체에 SIGTERM, SIGKILL 순으로 보낸다. 시작 후 서버가 종료되거나 출력을 닫으면 대기 중인 호출과 이후 호출은 `MCP server "<name>" exited with code N: <stderr>`로 바로 실패한다. 슬롯은 `failed`가 된다. 모델이 의존하는 상태가 서버에 있었을 수 있으므로 자동으로 다시 시작하지 않는다. 다시 시작하는 방법은 오류가 알려 준다. TUI에서는 `/resume`, 다른 호스트에서는 새 세션이다. ACP는 stdin이 닫히면 모든 세션의 서버를 끝낸다. `ListMcpResources`는 그런 서버를 `<server>  failed: <이유>` 한 줄로 보여 준다. 인용하는 서버 텍스트는 최대 500자이고, 6자 이상인 설정 비밀은 `[redacted]`로 바꾼다. `env`와 `headers` 값, `args`에서 비밀로 보이는 플래그와 헤더(`-H "Authorization: …"`)의 값, URL 쿼리 값과 userinfo, 저장된 OAuth 토큰이다.
- 서버가 보내는 요청 중 `ping`에는 `{}`로 답하고 `elicitation/create`는 호스트로 넘긴다. 나머지는 `Method not found`다.
- 빌트인 이름이 충돌하면 빌트인이 이긴다.
- `tools` / `excludeTools`로 서버 네이티브 이름을 거른다.
- HTTP는 optional headers.
- OAuth는 회사 브로커가 없다. 선택적 PKCE 루프백이 `~/.ravenclaw/mcp-oauth/<server>.json`에 토큰을 둔다. stdio에는 필요 없다.
- elicitation은 `askUserHost`이고 `dontAsk`가 아닐 때만 `AskUser`로 중계한다. 아니면 cancel.
- 리소스 툴은 `ListMcpResources` / `ReadMcpResource`다. deferred unlock.
- 부팅 후 늦게 준비된 툴은 `refreshTools` → `appendDeferredMcpTools`다. frozen prefix를 다시 정렬하지 않고 뒤에만 붙인다. 모델이 보려면 `ToolSearch`/`ToolCall`이 필요하다.

`/mcp`는 설정에 적힌 서버를 나열한다. `/reload`로 새 서버가 세션에 뜨지 않는다. 검증은 `raven mcp tools`(또는 `probe`)다.

로컬 플러그인(`~/.ravenclaw/plugins/<name>/plugin.json`, 신뢰한 프로젝트의 `.ravenclaw/plugins`)은 MCP와 같은 풀에 merge된다. 실행 전 leftover-ask다.

---

## Cron

잡 파일은 `~/.ravenclaw/cron/jobs.json`이다. 스토어는 mkdir lock으로 claim-before-execute한다. 같은 id의 겹치는 fire는 건너뛴다. running lease는 2시간이다.

스케줄:

- 5필드 UTC cron
- `every <n>s|m|h` — 최소 15초 (`MIN_INTERVAL_MS`)
- `@hourly` → `0 * * * *`, `@daily` → `0 0 * * *`

fire는 새 `dontAsk` 세션을 연다. `lockHolder`는 `cron`이다. surface는 headless라 included gateway가 `placementRequired`면 BYOK로 남는다. 기본 timeout 600초(15초–1시간). optional `preScript`(30초), `skipMemory`(`--bare`), `verifyOnStop`.

진입점:

- `raven cron add|list|rm|on|off`
- `raven cron tick` — 한 번
- `raven cron watch` — 15초 poll
- Ink/OpenTUI ticker 15초
- `/cron`
- 루트 툴 `CronCreate` / `CronList` / `CronDelete` / `CronSetEnabled`

---

## Local gateway vs Slack/Discord vs included gateway

세 가지를 섞지 않는다.

**Local gateway (`raven serve`)**는 이 머신에서 도는 루프백 HTTP다. HMAC webhook과 Bearer turn API를 제공한다. 채팅 플랫폼을 말하지 않는다.

**Slack / Discord**는 serve의 플러그인이 아니다. 각각 Socket Mode / Gateway를 붙인 형제 호스트다. 같은 `createChatSessionHost`와 `queryLoop`를 쓰지만, bind 주소나 webhook 경로를 열지 않는다. Slack은 allowlist만, Discord는 allowlist + DM pairing + inbound ledger다.

**Included gateway**는 선택적 원격 모델 제공자다. `included.enabled: true`이고 `included.gatewayUrl`이 실제 URL이며 `GET /v1/entitlement`가 세션을 받아들일 때만 쓴다. 그때 `funding: included`가 찍히고 광고가 붙을 수 있다. probe가 거절하면 BYOK로 떨어진다.

헤드리스(`exec`, `smoke`, `acp`, cron fire, serve, slack, discord)는 gateway가 `placementRequired`를 주면 신규 세션을 included로 열지 않는다. 이미 included로 찍힌 세션을 resume하면 gateway를 유지한다. gateway가 없으면 `IncludedResumeError`다. BYOK 키로 조용히 바꾸지 않는다.

`hasPaidCapacityPlan`은 cap을 올린다. 광고를 끄지 않는다. Pro = no-ads가 아니다.

광고 피드는 채팅 텍스트와 거친 디바이스 신호만 보낼 수 있다. 저장소 내용은 보내지 않는다. 빈 `feedUrl`은 소켓을 열지 않는다.

---

## Config 해석 순서

`loadConfig` (`packages/core/src/config.ts`):

1. `RAVENCLAW_HOME`이 있으면 그 디렉터리, 없으면 `~/.ravenclaw`.
2. `config.yaml`을 읽는다. 없으면 빈 객체.
3. `.env`를 읽고, process env가 같은 키를 이긴다. 시크릿은 env가 공급한다.
4. provider 선택: `--provider` > `config.yaml` `provider:` > env 추론(`ANTHROPIC_API_KEY` → anthropic, `OLLAMA_HOST` → ollama, `VLLM_BASE_URL` → vllm, `OPENAI_API_KEY`/`OPENAI_BASE_URL` → openai_compat, 그다음 `ORCAROUTER_API_KEY` → orcarouter). `ORCAROUTER_BASE_URL`만으로는 고르지 않는다. 없으면 에러.
5. model: `--model` > `config.yaml` `model:` > `defaultModelForProvider(provider)`.
6. permission: `--dont-ask`면 `dontAsk`, 아니면 `--permissionMode` / yaml / `default`.
7. `exec` / `smoke` / `serve`는 argv 단계에서 이미 `dontAsk`다.

플래그가 yaml보다 이긴다. yaml이 env보다 provider *선택*을 이긴다. 키 값 자체는 여전히 env/`.env`다.

기타 필드: `maxRounds`(80), `childMaxRounds`(30), `compact`, `ads.feedUrl`, `included`, `terminal.backend` (`local`|`docker`), `mcp.servers`, `tools.network`, `slack`, `discord`, `review.background`, `contextWindow`, `prices`, `specialistModel`, `auxiliary`.

---

## 데이터가 어디에 저장되는지

홈은 `$RAVENCLAW_HOME` 또는 `~/.ravenclaw`다. `ensureHomeDir`이 `skills`, `logs`, `tool-results`를 만든다.

| 경로 | 내용 |
|---|---|
| `~/.ravenclaw/.env` | API 키. mode `0600`을 권장 |
| `~/.ravenclaw/config.yaml` | 모델, provider, MCP, slack/discord, ads, included, `instructionFiles` |
| `~/.ravenclaw/state.db` | 세션, 메시지, FTS5, 락, mailbox, deliveries |
| `~/.ravenclaw/USER.md`, `MEMORY.md` | 유저/에이전트 메모리 |
| `~/.ravenclaw/skills/` | 유저 스킬 |
| `~/.ravenclaw/skills-disabled.json` | 비활성 스킬 |
| `~/.ravenclaw/agents/` | 디스크 에이전트 |
| `~/.ravenclaw/plugins/` | 로컬 플러그인 |
| `~/.ravenclaw/hooks.json` | 유저 훅 |
| `~/.ravenclaw/permissions.json` | 유저 allow/deny |
| `~/.ravenclaw/trusted-projects.json` | `raven trust`로 신뢰한 프로젝트 (0600) |
| `~/.ravenclaw/project-permissions.json` | 신뢰하지 않은 프로젝트의 프로젝트 범위 "항상 허용" (0600) |
| `~/.ravenclaw/cron/jobs.json` | 스케줄 |
| `~/.ravenclaw/pairing.json`, `pairing-pending.json` | Discord pairing |
| `~/.ravenclaw/gateway/sessions.json` | serve/chat sessionKey → session id |
| `~/.ravenclaw/prompt-history.jsonl` | TUI 히스토리 |
| `~/.ravenclaw/logs/` | 라운드 로그 |
| `~/.ravenclaw/tool-results/` | 큰 Bash 출력 |
| `~/.ravenclaw/mcp-oauth/` | MCP OAuth 토큰 |
| `<cwd>/.ravenclaw/` | 프로젝트 스킬, 에이전트, 플러그인, hooks, permissions, `plan.md`, `tasks.json`, `lsp.json`, `MEMORY.md`/`USER.md`, worktrees |
| `<cwd>/AGENTS.md` 등 | 프로젝트 지시. `raven init`이 없으면 작성 |

이 프로세스는 사용자와 같은 OS 유저다. 네트워크 샌드박스는 없다. Docker terminal backend(kind+image)는 허용된 Bash, Grep/Glob, Read/Write/Edit/ApplyPatch/ListDir/ReadSubtree, NotebookEdit, in-tree Memory, file-history undo restore/remove가 어디서 도는지 바꿀 뿐, 권한 결정을 바꾸지 않는다. omit/local/이미지 없는 docker는 Grep/Glob가 호스트 `rg`/walk, 파일 툴은 호스트 WorkspaceFs jail, NotebookEdit는 호스트 I/O(jail 후), Memory는 호스트 `node:fs`, file-history undo는 호스트. docker에서 `projectCwd`가 cwd 밖이면 Memory는 `Memory failed: outside workspace`. snapshot은 호스트. TodoWrite·Skill은 호스트다. `dontAsk` 대체가 아니다.

---

## 확장 포인트

호스트를 늘리거나 루프를 복제하지 않고 아래만 연다.

- **Provider** — `Provider` 포트 구현을 `createProvider`에 추가한다.
- **툴** — `Tool`을 풀에 넣는다. leftover-ask와 pairing을 지킨다.
- **MCP** — `config.yaml`에 서버를 적는다. 빌트인 이름과 충돌하면 빌트인이 이긴다.
- **플러그인** — `plugin.json`의 command 툴. leftover-ask.
- **디스크 에이전트** — `.ravenclaw/agents/*.md`.
- **스킬** — agentskills.io frontmatter. builtin은 12개다. `gamedev`는 라우터 하나 뒤의 vendor 카탈로그(74)이며, 74개를 최상위 builtin으로 두지 않는다. `cursor-pack`은 vendor한 MIT 팩이다(워크플로, 원칙, MCP 맵). 라우터 하나 뒤이며 marketplace가 아니다. `game-design`은 그 라우터를 열기 전에 한 페이지를 쓴다. `team-design`은 프로젝트 에이전트와 스킬을 `.ravenclaw/` 아래에 설계하는 원래 문장이다.
- **훅** — `hooks.json` 라이프사이클 / `pre_tool`.
- **권한 규칙** — session / user / project JSON.
- **terminal backend** — `local` | `docker`. Bash, Grep/Glob, 파일 툴, NotebookEdit, in-tree Memory, file-history undo restore/remove가 같은 객체를 쓴다. docker에서 `projectCwd`가 cwd 밖이면 Memory는 `Memory failed: outside workspace`. snapshot은 호스트. TodoWrite·Skill은 호스트다. `dontAsk` 대체가 아니다.
- **TUI 표면** — Ink 또는 OpenTUI. 루프는 공유.
- **SDK** — `createRavenSession`.
- **chat host** — Slack/Discord처럼 `createChatSessionHost` + admit 함수.

새 메시징 플랫폼을 추가할 때도 `queryLoop`를 복사하지 않는다. admit과 세션 키와 leftover-ask 중계만 만든다.

---

## 명시적 non-goals

아래는 의도적으로 없다. 이슈/PR에서 “다른 에이전트에 있으니”로 넣지 않는다.

- **25 messaging adapters.** Slack과 Discord만 형제 호스트로 둔다. Hermes식 멀티 플랫폼 게이트웨이를 만들지 않는다.
- **Electron / 데스크톱 셸.** CLI가 제품이다.
- **플러그인 marketplace.** 로컬 `plugin.json`과 MCP만.
- **computer-use / 브라우저 조종 / Playwright 기본 풀.**
- **Pro = no-ads.** 유료는 included cap이다. 광고 침묵 SKU가 핵심 스토리가 아니다.
- **`execute_code` 샌드박스 툴.** `Bash`와 권한 규칙으로 충분하다.
- **공식 19-skill 복사.** `anthropics/skills`의 문서/예제/프로덕트 스킬을 vendor하지 않는다. builtin은 12개다. 그중 8개와 `game-design`, `team-design`은 원래 RavenClaw 문장이고, `gamedev`는 서드파티 Apache-2.0 팩(카탈로그 74개, 라우터 하나)이다. `cursor-pack`은 vendor한 MIT 팩이다(워크플로, 원칙, MCP 맵). 라우터 하나 뒤이며 marketplace가 아니다. 이름만 겹치는 `frontend-design` / `mcp-builder`도 원문 프롬프트를 베끼지 않는다. `raven play`와 `/play`는 웹 게임을 `127.0.0.1`에서 열고 OS 브라우저를 연다. 콘솔과 스크린샷은 가져오지 않는다.
- **bypass / yolo / auto-allow-all-Bash.**
- **Convergence direction.** durable은 계속 opt-in 런타임이고 core 루프를 대체하지 않는다. 공유 정책 모듈(`loadPermissionRules`의 permission rules, `isReadOnlyToolName`의 이름 기반 replay 분류)은 core에 있고 SDK 어댑터(`packages/sdk/src/durable.ts`)가 쓴다. 그래서 deny 규칙이 durable에도 적용되고 replay 안전성이 가짜 입력으로 `isReadOnly`를 부르는 데 기대지 않는다.
- **회사 RavenClaw 백엔드 필수.** BYOK가 완전하다.
- **pets / buddy / grove / voice / kanban / mixture-of-agents.**

클린룸을 다시 적는다. 계약만 가져오고 소스와 프롬프트는 가져오지 않는다.
