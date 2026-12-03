# RavenClaw에서 ChatGPT 플랜으로 Codex 사용

**상태** 설계 초안 · 기준 커밋 `65dc71f`

API 키 없이 개인 ChatGPT 플랜으로 RavenClaw에서 코드 작업을 실행하려는 사용자를 위해 `raven codex` 모드를 제안한다. RavenClaw CLI가 입력, 스트리밍 출력, 취소를 처리하고, OpenAI의 로컬 Codex App Server가 로그인, 모델 호출, 도구 실행을 맡는다. 첫 버전은 로컬 단일 사용자와 텍스트 입력을 대상으로 한다. [Codex App Server](https://learn.chatgpt.com/docs/app-server), [ChatGPT 플랜으로 Codex 사용](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan)

## 연결 방식

| 사용 목적 | 공식 경로 | RavenClaw 적용 |
| --- | --- | --- |
| API 키 없이 ChatGPT 계정으로 코드 작업 | ChatGPT 계정으로 로그인하고 Codex 사용 한도를 적용한다. [Codex 인증](https://learn.chatgpt.com/docs/auth) | `raven codex`에서 Codex 턴 전체를 실행한다. |
| 구독 혜택으로 기존 RavenClaw 도구와 세션 사용 | 자격을 충족하는 Pro·Business 구독은 소유한 API 조직에 크레딧을 연결할 수 있다. 연결된 조직의 프로젝트 API 키로 요청한다. 무료 크레딧 소진 시 구매 크레딧이 남아 있으면 계속 차감된다. [ChatGPT 구독자 API 크레딧](https://developers.openai.com/api/docs/guides/chatgpt-api-credits) | 현재 `openai_compat`와 `OPENAI_API_KEY` 설정을 사용한다. 코드 변경 없이 적용할 수 있다. |

### 현재 코드와의 접점

- OpenAI 직접 연결은 `OPENAI_API_KEY`를 사용한다. 저장소에는 Anthropic, OrcaRouter, Ollama, vLLM과 RavenClaw의 included gateway 경로도 있다. ChatGPT 계정 연결은 별도 실행 모드로 추가한다. [config.ts](../../../packages/core/src/config.ts), [registry.ts](../../../packages/providers/src/registry.ts), [engine.ts](../../../packages/cli/src/engine.ts)
- `Provider.stream()`은 시스템 지시, 메시지, 도구 스키마를 받아 모델 응답과 도구 호출을 스트리밍한다. RavenClaw 엔진이 이후 도구 실행과 세션 기록을 담당한다. App Server의 `turn/start`는 Codex가 도구 실행까지 관리하는 턴을 시작한다. 따라서 `ProviderKind`, `Funding`, `Provider.stream()`의 계약은 기존 모델 호출에 사용하고, `raven codex`는 `bootCli` 전에 별도 분기로 진입한다. [types.ts](../../../packages/core/src/types.ts), [CLI 진입점](../../../packages/cli/src/index.ts), [App Server 턴 API](https://learn.chatgpt.com/docs/app-server)

## 사용자 인터페이스

```bash
raven codex login
raven codex status
raven codex models
raven codex
raven codex --model <model-id> --write
raven codex logout
```

- `login`은 공식 브라우저 로그인을 열고 완료 후 ChatGPT 로그인 상태를 확인한다. 브라우저를 열 수 없는 환경에서는 URL을 대화형 터미널에 표시한다. 로컬 콜백에 접근하기 어려운 환경의 디바이스 로그인은 후속 범위다.
- `status`는 런타임 버전, 로그인 상태, 제공되는 경우 플랜 유형과 Codex 사용 한도 및 초기화 시간을 보여 준다. 한도 조회 실패 시 로그인 상태와 한도 조회 실패를 각각 표시한다. `models`는 로그인한 계정에 제공되는 모델을 페이지 끝까지 조회한다. `--model`을 생략하면 Codex가 기본 모델을 선택하고, 지정한 모델을 사용할 수 없으면 해당 오류를 보여 준다.
- `raven codex`는 실행 디렉터리를 작업 루트로 사용하는 대화형 세션을 연다. 여러 입력을 같은 Codex 스레드에 순차 전송한다. `Ctrl+C`는 처리 중인 턴을 중단하고 입력 대기로 돌아간다. 입력 대기 중 `Ctrl+C` 또는 EOF는 세션을 종료한다. `--write`는 실행 시 명시적으로 선택하는 작업 디렉터리 쓰기 권한이다. 해당 세션 내에서 `/status`로 계정과 사용량을 확인할 수 있다.
- `logout`은 RavenClaw 전용 Codex 프로필을 로그아웃한다. 이후 실행은 `raven codex login`을 안내한다. 상태 조회 결과와 오류에 이메일, 인증 URL, 토큰을 남기지 않는다. 로그인 URL은 `login` 과정에서만 브라우저 또는 사용자 터미널로 전달한다.

## 인증과 실행 환경

1. `packages/cli/src/index.ts`에서 `codex` 하위 명령을 처리한다. `packages/cli/src/codex/`에 명령 처리, stdio JSON-RPC 클라이언트, 턴 이벤트 표시를 둔다. Codex CLI는 사용자가 설치한 실행 파일을 `PATH`에서 찾고, 셸 없이 `app-server --listen stdio://`를 인자로 넘긴다. 구현 기준 후보는 로컬에서 스키마를 확인한 `0.166.0`이다. 호환 버전은 통합 검증으로 정한다. [App Server 전송과 스키마](https://learn.chatgpt.com/docs/app-server)
2. 자식 프로세스에만 `CODEX_HOME=$RAVENCLAW_HOME/codex`를 설정한다. Codex가 해당 프로필의 자격 증명을 관리하고 갱신한다. 자격 증명 저장은 Codex 설정 `cli_auth_credentials_store = "auto"`를 사용한다. 파일 저장으로 내려가면 프로필과 자격 증명의 접근 권한을 검증한다. RavenClaw는 자격 증명 파일을 읽거나 복사하지 않고 `.env`, `config.yaml`, SQLite에 토큰을 저장하지 않는다. 기존 Codex CLI의 로그인 격리는 파일 저장과 OS 자격 증명 저장소 양쪽에서 검증한다. [Codex 자격 증명 저장](https://learn.chatgpt.com/docs/auth#credential-storage)
3. `initialize`에 RavenClaw 클라이언트 정보를 전달하고 `initialized`를 보낸다. `account/login/start`의 관리형 `chatgpt` 모드를 사용하고, 같은 `loginId`의 `account/login/completed`를 받은 뒤 `account/read`로 확인한다. 취소와 시간 초과는 `account/login/cancel`로 정리한다. `account/logout`과 `account/rateLimits/read`를 각각 로그아웃과 사용량 조회에 사용한다. [App Server 계정 API](https://learn.chatgpt.com/docs/app-server)
4. 자식 환경은 필요한 OS 변수와 인증서 설정을 선별 전달한다. RavenClaw `.env`, API 키, 외부 토큰 및 모델 엔드포인트 재정의는 전달하지 않는다. 전용 프로필에 공식 OpenAI 모델 제공자와 ChatGPT 로그인 방식을 지정한다. 매 턴 시작 전 계정 유형을 확인하고, 스레드 응답에 보고된 `modelProvider`도 검사한다. 키 모드, 인증 만료, 구독 한도, 모델 접근 거절은 그 자리에서 표시한다. RavenClaw API 키나 included gateway로 자동 전환하지 않는다. [Codex 로그인 방식 제한](https://learn.chatgpt.com/docs/auth#enforce-a-login-method-or-workspace)
5. 기본은 `read-only`이고 `--write`는 작업 루트만 쓰기 허용한다. 도구의 네트워크 접근과 권한 상승은 비활성화한다. Codex 서비스와의 통신은 App Server가 맡는다. 환경 정책이 다르면 첫 턴을 보내기 전에 중단하고, 알 수 없는 서버 측 승인 요청은 승인 없이 거절한다. 첫 버전에서는 외부 MCP 서버와 플러그인을 로드하지 않는 구성을 검증한다. 조직 관리 정책은 Codex가 적용하며, 요청한 실행 정책과 양립할 수 없는 환경에서는 실행을 중단한다.

## 턴과 세션의 수명

- 세션마다 App Server 프로세스 하나와 `ephemeral: true`인 스레드 하나를 사용한다. 한 스레드당 활성 턴은 하나다. RavenClaw SQLite에 프롬프트, Codex 스레드 ID, 턴 이벤트를 저장하지 않는다. 세션 수명이 끝나면 다음 실행은 새 스레드에서 시작한다. 프로필의 로그인·로그아웃과 실행은 동시에 변경되지 않도록 프로필 잠금으로 직렬화한다. [App Server 스레드 API](https://learn.chatgpt.com/docs/app-server)
- `turn/start` 이후 `threadId`와 `turnId`가 일치하는 이벤트를 사용한다. `item/agentMessage/delta`를 출력하고, `item/completed`로 최종 메시지를 확정한다. 스트림 조각과 최종 전체 메시지는 중복 출력하지 않는다. `turn/completed`의 상태에 따라 완료, 중단, 실패를 표시한다. 최종 이벤트보다 먼저 연결이 끊기면 결과를 미확정으로 표시하고 같은 입력을 자동 재전송하지 않는다. [App Server 이벤트](https://learn.chatgpt.com/docs/app-server)
- 취소는 `turn/interrupt`로 요청하고 최종 `interrupted` 이벤트를 기다린다. 응답 시간이 지나면 자식 프로세스와 연결을 정리하고 미확정 상태로 끝낸다. 쓰기 모드에서 중단 전에 적용된 변경 사항은 작업 트리에 남을 수 있다. 초기 프로젝트 읽기, 명시적 쓰기 및 취소 시 이 동작을 확인한다. [App Server 턴 중단](https://learn.chatgpt.com/docs/app-server#interrupt-a-turn)
- Codex 모드의 한도는 Codex 사용량으로 표시한다. 이 모드에는 RavenClaw의 API 토큰 단가 기반 달러 추정을 적용하지 않는다. 사용 한도가 소진되면 제공되는 초기화 시간을 표시한다. [ChatGPT 플랜별 Codex 사용량](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan)

## 구현 순서와 완료 기준

| 단계 | 완료 기준 |
| --- | --- |
| 로컬 프로토콜 검증 | 설치된 버전으로 스키마를 생성하고 stdio 초기화, 관리형 브라우저 로그인, 플랜 및 모델 조회, 로그아웃을 확인한다. API 키를 제거한 환경에서 테스트 계정으로 턴 하나를 완료하고, API 키가 설정된 환경에서도 Codex 경로만 사용되는지 확인한다. 파일·키체인 저장 각각에서 기존 Codex 로그인과 독립적인지 확인한다. |
| CLI 명령과 턴 구현 | `raven codex`의 명령, 도움말, 셸 완성을 추가한다. 같은 세션의 두 번째 입력이 앞선 문맥을 사용한다. 읽기 전용에서 파일 쓰기가 차단되고 `--write`에서 작업 루트 내 편집이 완료되며, 루트 밖 쓰기와 도구 네트워크 접근은 차단된다. |
| 실패 처리와 회귀 검증 | 가짜 App Server로 응답 분할, 로그인 취소, 잘못된 인증 모드, 한도 소진, 모델 거절, 이벤트 중복, 사용자 중단, 자식 프로세스 종료를 검증한다. 시작 실패나 취소 후 잠금이 해제되고, 자격 증명 및 원시 RPC가 오류 출력에 남지 않는다. 기존 BYOK·로컬·included CLI와 SDK 테스트를 실행한다. |

## 후속 범위

Codex 스레드의 영속 저장과 재개, 기존 TUI에 모드 선택 추가, 대화형 권한 승인, SDK·ACP·서버·자동화 진입점은 각각 별도 계약을 정의한다. RavenClaw 자체 도구와 권한 훅, `/model`의 교차 제공자 전환, 되감기·분기·압축은 기존 엔진의 기능이다. Codex 모드에서 RavenClaw 도구를 사용하는 통합은 승인과 도구 결과를 왕복하는 방식으로 검토한다. 공개 App Server의 `dynamicTools`가 실험적이므로 초기 모드의 의존성에 포함하지 않는다. [App Server 동적 도구](https://learn.chatgpt.com/docs/app-server#dynamic-tool-calls-experimental)

## 설계 확인 상태

로컬 `codex-cli 0.166.0`에서 TypeScript 스키마를 생성해 계정 로그인·상태와 스레드·턴 요청 필드를 확인했다. 실제 사용자 로그인, 플랜 소비, OS 자격 증명 격리, 샌드박스 동작은 구현 단계의 통합 검증 항목이다.
