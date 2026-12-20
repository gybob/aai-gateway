[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | 한국어

---

# AAI Gateway: MCP 도구와 Skill 통합 관리, AI Agent 간 공유, 컨텍스트 토큰 99% 절감

[![npm version](https://img.shields.io/npm/v/aai-gateway)](https://www.npmjs.com/package/aai-gateway)
[![license](https://img.shields.io/npm/l/aai-gateway)](./LICENSE)

---

## 무엇인가요

**AAI** = **Agent App Interface**

AAI Gateway는 Agent App의 인터랙션 게이트웨이입니다.

**Agent App**이란? Agent App은 Agent가 사용할 수 있는 기능의 집합입니다. 예를 들어:

- **MCP Server**는 하나의 Agent App — 도구 세트를 제공
- **Skill 패키지**도 하나의 Agent App — 하나 이상의 스킬을 제공

AAI Gateway에서는 이들을 **Agent App**으로 통합 관리합니다. 한 번 가져오면 모든 AI Agent에서 즉시 사용 가능합니다.

---

## 어떤 문제를 해결하나요

### 컨텍스트 팽창

기존 방식: 10개 MCP × 5개 도구 = **50개 전체 schema ≈ 7,500 토큰**, 매 대화마다 주입.

AAI Gateway: 각 Agent App은 **50 토큰 미만의 요약**만 필요하고, 상세 정보는 필요할 때 로드. **토큰 99% 절감.**

### 도구 찾기 어려움

기존 방식: GitHub 검색 → README 읽기 → JSON 설정 복사 → 연결 디버깅 → Agent 재시작.

AAI Gateway: **Agent에게 "AAI로 xxx 검색해줘"라고 말하면 — 자동 검색, 설치, 즉시 사용 가능**.

> "AAI로 브라우저 조작 도구 검색해줘"
>
> → 검색 → Playwright MCP 발견 → Agent가 한 줄 Agent App 요약 작성 → 설치 → 즉시 사용 가능, 재시작 불필요

> "AAI로 PPT 제작 스킬 검색해줘"
>
> → 검색 → PPT Skill 발견 → 스킬 설명을 Agent App 요약으로 사용 → 설치 → 즉시 사용 가능, 재시작 불필요

### 중복 설정

Claude Code, Codex, OpenCode에 각각 설정? AAI Gateway로 한 번 가져오면 모든 Agent가 즉시 공유.

---

## 빠른 시작 (30초)

**Claude Code:**

```bash
claude mcp add --scope user --transport stdio aai-gateway -- npx -y aai-gateway
```

**Codex:**

```bash
codex mcp add aai-gateway -- npx -y aai-gateway
```

**OpenCode** — `~/.config/opencode/opencode.json`에 추가:

```json
{
  "mcp": {
    "aai-gateway": {
      "type": "local",
      "command": ["npx", "-y", "aai-gateway"],
      "enabled": true
    }
  }
}
```

**[OpenClaw](https://openclaw.ai):**

```bash
openclaw plugins install openclaw-aai-gateway-plugin
```

설치 후, Agent에게 하고 싶은 것을 말하면 됩니다.

---

## 내장 도구

| 도구 | 설명 |
|------|------|
| `search:discover` | 자연어로 새 도구 검색 및 설치 |
| `mcp:import` | MCP Server를 Agent App으로 가져오기 |
| `skill:import` | Skill 패키지를 Agent App으로 가져오기 |
| `listAllAaiApps` | 등록된 모든 Agent App 목록 |
| `enableApp` / `disableApp` | Agent별로 Agent App 활성화/비활성화 |
| `removeApp` | Agent App 제거 |
| `aai:exec` | Agent App 내 특정 도구 실행 |

가져온 각 Agent App은 **`app:<app-id>`** 도구를 생성하며, 호출 시 전체 운영 가이드와 도구 목록을 반환합니다.

### 프리셋 Agent App (로컬에 설치된 경우에만 자동 검색)

| App ID | 이름 | 설명 |
|--------|------|------|
| `claude` | Claude Code | AI 코딩 어시스턴트, 코드 편집·분석·개발 |
| `codex` | Codex | OpenAI 기반 AI 코딩 어시스턴트 |
| `opencode` | OpenCode | AI 개발 어시스턴트, 파일 편집·명령 실행 |

---

## 백그라운드 작업과 스킬 호출

버전 2에는 Node.js 20 이상이 필요합니다. `session/new`로 세션을 만든 뒤 다음 인수를 `aai:exec`에 전달합니다. Codex 세션을 만들 때 `approvalPolicy: "auto"`로 자동 검토를, `"parent"`로 상위 에이전트의 검토를 선택합니다. 두 방식 모두 작업 공간 샌드박스를 유지합니다.

```json
{
  "app": "codex",
  "tool": "turn/start",
  "args": {
    "sessionId": "<sessionId>",
    "outputMode": "final",
    "prompt": [{ "type": "text", "text": "테스트를 실행하고 실패 원인을 요약하세요." }],
    "background": true,
    "notification": { "mode": "auto" }
  }
}
```

MCP Tasks를 지원하는 클라이언트는 작업을 자동으로 추적합니다. 다른 클라이언트에서는 반환된 `taskId`로 `turn/wait`를 호출해 완료 또는 입력 요청을 기다리고, `turn/poll`로 진행 상황을 확인하며, `turn/result`로 결과를 다시 읽을 수 있습니다. Codex 세션에서 `approvalPolicy: "parent"`를 선택하거나 들어오는 승인 요청에 `reviewRoute: "parent"`를 지정하세요. `background: true`여도 승인 창 대신 작업 ID를 반환합니다. `input_required`에는 `turn/respondPermission`으로 응답하세요. MCP Tasks를 지원하는 호스트에서는 원래 `taskId`와 `background: true`로 `turn/watch`를 호출하세요. 입력 요청이나 작업 종료 시 모니터가 완료됩니다. 원래 작업을 확인하고 승인 후 필요하면 다시 등록하세요. 자동 재개는 호스트에 따라 달라집니다.

모니터링 결과의 `watchId`는 모니터의 ID입니다. 승인과 결과 조회에는 원래 작업의 `observed.taskId`를 사용하세요. `watchMode=poll`이면 `watchFallbackReason`에서 이유를 확인할 수 있습니다. `aai-gateway service logs NAME watchId=ID`로 모니터링 로그를 조회하세요.

마지막 답변만 받으려면 `turn/start` 또는 `turn/result`에 `outputMode: "final"`을 지정하세요. `turn/wait`에서 `"none"`을 사용하면 본문을 생략합니다. 기본값은 `"full"`입니다. 메시지 경계를 확인할 수 없으면 `final`은 전체 출력과 `outputFallbackReason`을 반환합니다.

2.3부터 등록한 세션은 같은 워커에서 기존 `sessionId`로 `turn/start`를 호출하면 지원되는 어댑터에서 자동 복원됩니다. `session/list`와 `session/status`로 확인하고 `session/resume`으로 복원하거나 `session/forget`으로 유휴 세션 등록을 지울 수 있습니다. 중단된 작업은 자동으로 다시 실행되지 않습니다.

Unix 및 Node.js 22.13 이상에서는 `npx -y aai-gateway --connect`로 MCP 클라이언트 이름별로 서비스를 분리합니다. 같은 이름의 세션은 서비스를 공유합니다. 별도로 격리하려면 서로 다른 이름을 지정하고 의도적으로 공유할 때만 같은 `--connect work`를 사용하세요. `aai-gateway service list`로 연결과 작업 소유자를 확인할 수 있습니다. 장애 후 호출을 재실행하지 않고 연결을 복구합니다. `turn/list`로 중단된 작업을 확인하고 모니터를 다시 등록하세요.

스킬 원본은 그대로 유지합니다. 설치 방식에 따라 MCP 도구를 직접 사용하거나 `app:<id>`에서 확인한 뒤 `aai:exec`로 호출하세요. 같은 작업을 두 경로로 중복 실행하지 마세요. [알림 및 복구](docs/architecture.md#async-tasks)

---

## 아키텍처

![아키텍처](images/architecture.ko.svg)

---

## 개발자: Agent App을 자동 검색 가능하게 하기

`aai.json` 설명 파일을 작성하여 `src/discovery/descriptors/`에 제출하세요. 사용자의 로컬 환경이 `discovery.checks` 조건을 충족하면 Agent가 자동으로 당신의 Agent App을 검색합니다.

```json
{
  "schemaVersion": "2.0",
  "version": "1.0.0",
  "app": {
    "name": { "default": "My App", "ko": "내 앱" }
  },
  "discovery": {
    "checks": [
      { "kind": "command", "command": "my-app" }
    ]
  },
  "access": {
    "protocol": "mcp",
    "config": {
      "command": "my-app-mcp",
      "args": ["--stdio"]
    }
  },
  "exposure": {
    "summary": "사용자가 X를 하고 싶을 때 사용."
  }
}
```

`discovery.checks`는 세 가지 검사 유형 지원: `command`(명령어 존재), `file`(파일 존재), `path`(디렉터리 존재).

지원 프로토콜: `mcp`, `skill`, `acp-agent`

새로운 Agent App 설명 파일 [PR 제출](../../pulls) 또는 [Issue 열기](../../issues)로 피드백을 보내주세요.
