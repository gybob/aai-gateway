# AAI Gateway Architecture

## 1. Project Structure

```
aai-gateway/
├── src/
│   ├── index.ts                 # Library entry point (exports)
│   ├── cli.ts                   # CLI entry point (--version, --help, start server)
│   ├── core/                    # Core business logic
│   │   ├── index.ts
│   │   ├── gateway.ts          # Main Gateway class (all business logic)
│   │   ├── seed.ts             # Seeds pre-built ACP agent descriptors on startup
│   │   ├── tool-definitions.ts # Gateway tool schemas & guide generation
│   │   ├── importer.ts         # MCP/Skill import helpers, validation, env substitution
│   │   ├── parsers.ts          # Argument parsing & log summarization
│   │   ├── search-guidance.ts  # Search guidance content for discover tool
│   │   ├── app-registry.ts     # In-memory app registry
│   │   ├── execution-coordinator.ts # Execution routing
│   │   ├── guide-service.ts    # Guide generation
│   │   ├── import-service.ts   # MCP/Skill import orchestration
│   │   └── background/         # Background tasks
│   │       ├── task-manager.ts
│   │       └── turn-cleanup.ts
│   ├── executors/               # Protocol executors
│   │   ├── interface.ts        # Executor interface
│   │   ├── mcp.ts              # MCP executor (stdio, HTTP, SSE)
│   │   ├── skill.ts            # Skill executor (SKILL.md reader)
│   │   ├── acp.ts              # ACP agent executor (JSON-RPC over stdio)
│   │   ├── events.ts           # Execution events/observers
│   │   └── acp-tool-schemas.ts # ACP tool definitions
│   ├── discovery/               # Descriptor checks & pre-built agents
│   │   ├── index.ts            # Re-exports evaluateDescriptorAvailability
│   │   ├── checks.ts           # Availability checks (command, file, dir)
│   │   └── descriptors/        # Pre-built ACP agent descriptors
│   │       ├── claude-code-agent.ts
│   │       ├── codex-agent.ts
│   │       └── opencode-agent.ts
│   ├── storage/                 # Persistent storage
│   │   ├── index.ts
│   │   ├── registry.ts         # Generic file-based registry
│   │   ├── mcp-registry.ts     # MCP import registry
│   │   ├── skill-registry.ts   # Skill import registry
│   │   ├── managed-registry.ts # Managed app registry (scans aai.json files)
│   │   ├── cache.ts            # In-memory cache with TTL
│   │   ├── agent-state.ts      # Per-agent state & app policy
│   │   └── paths.ts            # Path utilities
│   ├── guides/                  # Guide generation
│   │   └── app-guide-generator.ts
│   ├── mcp/                     # MCP protocol layer
│   │   ├── server.ts           # MCP request dispatch
│   │   ├── tasks.ts            # Tasks extension and notification transport
│   │   └── daemon.ts           # Optional shared Unix worker
│   ├── types/                   # Type definitions
│   │   ├── index.ts
│   │   ├── aai-json.ts         # Core AaiJson interface
│   │   ├── executor.ts         # Executor types
│   │   ├── storage.ts          # Storage types
│   │   └── caller.ts           # CallerContext type
│   ├── parsers/
│   │   └── schema.ts           # Zod schema validation
│   ├── utils/                   # Utilities
│   ├── errors/
│   │   └── errors.ts           # AaiError class
│   └── version.ts
```

---

## 2. Layer Architecture

### 2.1 Entry Points

#### **CLI Entry** (`src/cli.ts`)

Minimal CLI — supports `--version`, `--help`, and starting the MCP server.

#### **Library Entry** (`src/index.ts`)

Exports public APIs: `Gateway`, `createGatewayServer()`, `seedPrebuiltDescriptors()`, executors, storage, and parsing utilities.

---

### 2.2 MCP Server Layer (`src/mcp/server.ts`)

Protocol entry point with task and transport adapters. Handles only MCP protocol concerns:

- Creates `Gateway` instance and delegates all business logic
- `setupHandlers()` maps MCP requests to Gateway methods
- `toCallToolResult()` converts `GatewayTextResult` to MCP `CallToolResult`
- `notifyToolsListChanged()` for hot-reload after imports

**Does NOT contain**: business logic, tool definitions, argument parsing, or app resolution.

---

### 2.3 Core Gateway Layer (`src/core/gateway.ts`)

Central business logic (~450 lines). Protocol-agnostic — returns `GatewayTextResult` objects.

**Key Methods:**
| Method | Description |
|--------|-------------|
| `initialize()` | Seed pre-built descriptors, scan managed apps, start background tasks |
| `createCallerContext()` | Build CallerContext from MCP client info |
| `listTools()` | Build tool list with progressive disclosure |
| `handleAppGuide()` | Return full app guide with tool schemas |
| `handleExec()` | Execute tool via ExecutionCoordinator |
| `handleMcpImport()` | 2-phase MCP import (inspect → finalize) |
| `handleSkillImport()` | Skill import |
| `handleSearchDiscover()` | Search for MCP/skill |
| `handleListAllApps()` | List all apps with status |
| `handleEnableApp()` | Enable app for caller |
| `handleDisableApp()` | Disable app for caller |
| `handleRemoveApp()` | Remove app globally |

**App Resolution:**
- `resolveManagedApp()` — find app in registry
- `resolveManageableApp()` — find manageable (non-seeded) app
- `resolveApp()` — general app lookup

**Visibility:**
- `listVisibleApps()` — apps enabled for the current caller
- `listManageableApps()` — all apps including disabled
- `isAppEnabledForCaller()` — check per-agent policy

---

### 2.4 Tool Definitions (`src/core/tool-definitions.ts`)

Gateway tool schema definitions, extracted from the old server.ts.

**Key Functions:**
| Function | Description |
|----------|-------------|
| `buildGatewayToolDefinitions()` | All gateway tool schemas |
| `getGatewayToolDefinition()` | Get specific tool schema |
| `isGatewayExecutionTool()` | Check if tool is execution tool |
| `generateGatewayToolGuide()` | Generate guide for gateway tool |
| `generateMcpImportGuide()` | Generate MCP import guide |

**Gateway Tools:**
| Tool | Description |
|------|-------------|
| `aai:exec` | Execute any tool |
| `mcp:import` | Import MCP server (2-phase) |
| `skill:import` | Import skill |
| `skill:create` | Create a new skill |
| `search:discover` | Search for MCP/skill |
| `listAllAaiApps` | List all apps |
| `disableApp` | Disable app for caller |
| `enableApp` | Enable app for caller |
| `removeApp` | Remove imported app |

---

### 2.5 Seed Mechanism (`src/core/seed.ts`)

Seeds pre-built ACP agent descriptors on every startup.

- Loads descriptors from `src/discovery/descriptors/*-agent.ts`
- Writes them as `aai.json` to `~/.local/share/aai-gateway/apps/<appId>/`
- Always overwrites to ensure code is the source of truth

---

### 2.6 Execution Layer

#### **ExecutionCoordinator** (`core/execution-coordinator.ts`)

Routes execution to appropriate executors. Parameterless constructor (no SecureStorage/ConsentManager dependencies).

**Routing:**
- `mcp` → `McpExecutor`
- `skill` → `SkillExecutor`
- `acp-agent` → `AcpExecutor`

#### **Executors** (`src/executors/`)

| Protocol | Executor | Transport |
|----------|----------|-----------|
| `mcp` | McpExecutor | stdio, streamable-http, SSE |
| `skill` | SkillExecutor | File-based (SKILL.md) |
| `acp-agent` | AcpExecutor | JSON-RPC 2.0 over stdio |

---

### 2.7 Discovery Layer (`src/discovery/`)

Reduced to two concerns:

1. **Availability checks** (`checks.ts`) — `evaluateDescriptorAvailability()` runs discovery checks defined in aai.json descriptors (command path, file exists, directory exists)
2. **Pre-built descriptors** (`descriptors/`) — ACP agent definitions for Claude Code, Codex, OpenCode

---

### 2.8 Storage Layer (`src/storage/`)

Two directories:

**Shared data** (`~/.local/share/aai-gateway/`) — app descriptors, open for other apps to register:

```
~/.local/share/aai-gateway/
├── apps/
│   ├── <appId>/
│   │   └── aai.json          # App descriptor (single source of truth)
│   └── ...
├── mcp-registry.json          # MCP import metadata
└── skill-registry.json        # Skill import metadata
```

**Private config** (`~/.aai-gateway/`) — AAI Gateway's own config and state:

```
~/.aai-gateway/
├── config.json                # Config (logLevel, etc.)
├── .env                       # Sensitive values (${VAR_NAME} placeholders)
├── agents/
│   └── <agentId>.json         # Per-agent state (app overrides)
└── apps/
    └── <appId>.json           # App-wide policy (defaultEnabled, importer)
```

**Key Components:**
- `ManagedRegistry.scan()` — reads all `aai.json` files, runs availability checks, registers to AppRegistry
- `AgentState` — per-agent app overrides (enable/disable)
- `AppPolicyState` — per-app default visibility scope

---

## 3. Key Data Flows

### Startup Flow

```
1. createGatewayServer() creates Gateway instance
2. Gateway.initialize() runs:
   a. seedPrebuiltDescriptors() writes ACP agent aai.json files
   b. ManagedRegistry.scan() reads all aai.json, runs checks, populates AppRegistry
   c. BackgroundTaskManager starts TurnCleanupTask
      (ACP agents are not started here; each agent process is spawned on its first use)
3. MCP server connects stdio transport
```

### Tool Execution Flow

```
1. MCP request → server.ts → Gateway.handleExec()
2. Gateway resolves app via AppRegistry
3. Checks per-agent visibility
4. ExecutionCoordinator routes to correct executor
5. Executor executes and returns result
6. Gateway wraps in GatewayTextResult
7. server.ts converts to MCP CallToolResult
```

### Import Flow (MCP)

```
1. Agent calls mcp:import without summary (inspection phase)
2. Gateway inspects MCP server, lists tools
3. Returns tool list for agent to review
4. Agent calls mcp:import with summary + enableScope (finalize)
5. ImportService saves descriptor and policy
6. App added to AppRegistry
7. notifyToolsListChanged() triggers hot-reload
```

### Progressive Disclosure Flow

```
1. tools/list returns:
   - guide:<app-id> tools (one per visible app, summary only)
   - Gateway management tools
2. Agent calls guide:<app-id> to get full tool schemas
3. Agent calls aai:exec with app + tool + args to execute
```

---

## 4. Key Design Patterns

| Pattern | Usage |
|---------|-------|
| **Progressive Disclosure** | Summary-only tool list → on-demand full schemas |
| **Seed on Startup** | Pre-built descriptors always overwritten from code |
| **aai.json as Single Source of Truth** | All apps (imported, seeded) stored as aai.json |
| **Thin Protocol Layer** | server.ts handles MCP protocol only, delegates to Gateway |
| **Per-Agent Visibility** | AppPolicyState + AgentState control what each agent sees |
| **Singleton Executors** | `getMcpExecutor()`, `getSkillExecutor()` return cached instances |
| **2-Phase Import** | MCP import: inspect tools → finalize with summary |
| **Dotenv for Secrets** | `~/.aai-gateway/.env` with `${VAR_NAME}` placeholders |

---

## 5. Constants

### Timeouts

| Timeout | Duration |
|---------|----------|
| Downstream inactivity | 10 minutes |
| Turn poll wait | 30 seconds |
| Permission request | 5 minutes |
| Turn transition delay | 2 seconds |

### Turn Retention

| Retention | Duration |
|-----------|----------|
| Finished turn cleanup | 7 days |

## Async tasks

Version 2 runs on Node 20+ and keeps the v1 SDK for downstream MCP clients. The inbound v2 SDK accepts legacy stdio handshakes and the 2026-07-28 per-request envelope. The asynchronous API covers ACP turns, including Codex, Claude and OpenCode. Imported MCP tools and skill reads keep their existing synchronous contracts.

### Session recovery and output selection (2.3)

A named worker stores session IDs, app, cwd, timestamps, recovery capability and mode in its own SQLite database. Use the same profile and adapter account after restart. Plain stdio keeps this registry only in memory. Sessions created before 2.3 have no registration. Sessions with custom MCP server definitions require a new session because the registry omits server configuration and credentials.

Call `session/list` with `{}` for the app. Pass `{"sessionId":"…"}` to `session/status`, `session/resume` or `session/forget`. The latter removes only an idle registration. Task history and the adapter's conversation are retained independently. Registrations remain until forgotten.

On the first new prompt the worker coalesces concurrent opens, prefers ACP session/resume and uses session/load only for load-only agents. Historical updates are ignored. The saved approval mode must be accepted before task creation. A recoverable status describes eligibility. Missing history or a temporary adapter failure can still prevent reopening. Inspect `session_not_found` or `session_restore_failed` and retry explicit resume after fixing the cause. No task is created on a failed open. Session recovery never replays a prompt. The separate turn/resume workflow for interrupted work still requires review and a new session.

Set `outputMode` on turn/start or turn/resume to select a default for native MCP task results, turn/result and turn/wait. Override it per read. Incremental turn/poll is unchanged.

| Mode | Returned body |
| --- | --- |
| full (default) | Complete accumulated output and legacy result.content alias |
| final | Last assistant message after successful completion, no duplicate alias. Empty until completion or on failure. Use full for partial output. |
| none | Status, errors and pending permissions without the body |

The gateway tracks final_answer phase metadata and agent_message_chunk IDs separately from complete output. When boundaries are unavailable, including older snapshots, final returns the accumulated body with `outputFallbackReason: "message_boundaries_unavailable"`. Use `{"app":"codex","tool":"turn/wait","args":{"taskId":"…","outputMode":"none"}}` followed by `{"app":"codex","tool":"turn/result","args":{"taskId":"…","outputMode":"final"}}`.

### Start and observe

1. Call `aai:exec` with `{"app":"codex","tool":"session/new","args":{"cwd":"/absolute/project","approvalPolicy":"parent"}}`. Omit the Codex-only policy to keep the adapter default. `auto` selects `agent` and `parent` selects `workspace-write`. Use `session/set_mode` between turns only.
2. Call `turn/start` with that session ID and an ACP prompt array. The worker first reopens an eligible registration on demand. If this worker has no registration for the session, the call immediately returns `isError: true` with `code: "session_not_found"` and no task ID, even for background requests. Check existing tasks before starting a new session with `session/new`. Different sessions run concurrently. Turns on the same session queue in order.
3. For a normal tool response, retain the returned `taskId`. The legacy alias `turnId` still works. The table below lists the `tool` and `args` fields for subsequent `aai:exec` calls with the same `app`.

| Tool | Arguments | Effect |
|---|---|---|
| `turn/status` | `{"taskId":"…" }` | Immediate metadata and pending permission requests |
| `turn/list` | `{}` or `{"sessionId":"…"}` | All retained tasks for this app, optionally filtered |
| `turn/poll` | `{"taskId":"…","cursor":0,"timeoutMs":30000}` | Non-consuming delta read from a block offset. Use the returned cursor next time. Omitting cursor drains the legacy shared unread buffer. |
| `turn/wait` | `{"taskId":"…","timeoutMs":30000}` | Wait for input or termination, then return a snapshot. A timeout returns current state without stopping execution. Check `waitedMs` and `waitReason` (timeout, input_required or terminal). Poll and wait accept 0–300000 ms. |
| `turn/result` | `{"taskId":"…"}` | Repeatable snapshot with `result.content`, including partial output. Text is capped at 200000 characters. Check `truncated`. |
| `turn/respondPermission` | `{"taskId":"…","permissionId":"…","decision":{"type":"select","optionId":"allow_once"}}` | Review the actual options first. Use `{"type":"cancel"}` to reject a request. |
| `turn/cancel` | `{"taskId":"…"}` | Cancel a queued or active turn |

`status` is authoritative. `working` and `input_required` map to legacy `state` values `running` and `waiting_permission`. Only `completed`, `failed` and `cancelled` set `done`. Check `phase` for queued work. An ACP tool update does not finish the enclosing prompt. Collect every legacy delta or use the repeatable result. Prefer cursor reads across reconnects.

### Delivery and review

- A client declaring `io.modelcontextprotocol/tasks` on MCP 2026-07-28 can set `background: true` inside `turn/start` arguments. For native review it receives a native task handle, follows `tasks/get`, and can send `tasks/update` or `tasks/cancel`. Legacy clients still receive an ordinary turn handle. See the [Tasks extension](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks).
- To subscribe, pass `notifications.taskIds` to `subscriptions/listen` and check the acknowledged IDs. On reconnect, read each task first. Listen for `notifications/tasks` and use `tasks/get` after subscribing to cover races. The standard stream carries detailed task results. Cancel the subscription with `notifications/cancelled`. Task cancellation is a separate operation.
- Native `input_required` uses elicitation forms keyed by permission ID. For model-led review, choose `reviewRoute: "parent"` (the default for a Codex session configured with parent review) and use `turn/respondPermission`. Even with `background: true`, this route returns a normal task ID to avoid native dialogs. Use a separate native watch, a configured channel, a webhook consumer or polling. `reviewRoute: "native"` opts into client forms when supported. Routing only affects requests actually forwarded by the adapter. Check authorization and the exact command. Default to single-use approvals and ask the user before sensitive actions. Set `AAI_PERMISSION_MS` or `AAI_TURN_IDLE_MS` on the gateway to override the five- and ten-minute defaults.
- The optional `notification` field on `turn/start` accepts `{"mode":"auto","events":["input_required","completed","failed","cancelled"]}`. The filter controls channel and webhook hints. Native subscriptions and polling are independent. `poll` disables hints. Check task state after a hint and deduplicate by event ID and sequence.
- Set `AAI_CLAUDE_CHANNEL=1` only on a trusted host and explicitly enable the server in [Claude Code Channels](https://code.claude.com/docs/en/channels-reference). With `auto`, the gateway emits hints to that connection for non-native turns. Use `channel` to opt in explicitly. The client must stay connected and accept channel events.
- To use `webhook`, the operator supplies `AAI_TASK_WEBHOOK_URL` (HTTPS or loopback HTTP) and optionally `AAI_TASK_WEBHOOK_TOKEN` (Bearer). Never put credentials in tool arguments. The destination is fixed at the host. Delivery sends only app, status, taskId, eventId and sequence. Redirects are disabled. Transport failures, 429 and 5xx get up to two retries. Missed notifications do not invalidate results.

### Native monitors for parent review

Keep the original task ID from turn/start. Send a second aai:exec request on a Tasks-capable connection.

```json
{"app":"codex","tool":"turn/watch","args":{"taskId":"<original task ID>","background":true,"until":["input_required","completed","failed","cancelled"]}}
```

The returned native monitor ID belongs to this MCP connection. Subscribe to that ID and immediately call tasks/get to cover races. The monitor completes when input is required or the source ends, even if the source fails. Omit input_required from until to wait only for termination. Read result.structuredContent.observed for the source ID, status and next tool. No permission form or command is attached. Check the original turn/status for current permissions and respond with turn/respondPermission. Re-arm the monitor if work continues. For a terminal event read turn/result on the original ID. Cancelling the monitor via tasks/cancel leaves the original running.

The outer MCP `taskId` and `result.structuredContent.watchId` identify the monitor. Use `result.structuredContent.observed.taskId` for all turn operations.

When `watchMode=poll`, use turn/wait or turn/poll. Check `watchFallbackReason` to determine why the monitor was unavailable.

| Reason | Action |
| --- | --- |
| `background_not_requested` | Pass `background: true` to turn/watch. |
| `legacy_handshake` | Use a modern Tasks connection. Declaring Tasks in legacy initialize is insufficient. |
| `tasks_capability_missing` | Advertise the Tasks extension in the modern request metadata. |

Filter service logs by `watchId` or the source `taskId`. The gateway records creation, completion, cancellation, disconnection of active monitors, subscription notifications sent and the first terminal tasks/get request. These events cannot confirm whether the host woke a model.

On restart the worker records `worker_interrupted` for each unfinished turn. A successful resume creates a `task_resumed` record linking the original ID to `resumedBy`. The original failure remains available in turn/result. Only interruptions without a continuation appear in `interruptedTasks`.

Hosts determine whether a completion notification triggers model inference. Monitor IDs do not survive disconnect. Up to 1024 monitors are retained per connection, with finished monitors eligible for eviction after an hour. Adapter permission options remain available unchanged. Audit records include optionKind when the adapter supplies a standard ACP kind.

### Optional local worker

On Unix with Node 22.13+ use `npx -y aai-gateway --connect` for automatic startup and reuse per upstream MCP client name. The first frame must provide clientInfo.name in initialize or the modern MCP envelope. Sessions with the same name reuse a process. A name is self-reported and is not authentication. Separate agents that use the same name by assigning explicit distinct profiles such as `--connect work-codex` and `--connect work-claude`. Using `--connect work` everywhere intentionally shares one process and one failure domain. Existing named configurations keep their meaning. Profiles separate worker processes, live sessions, logs and journals. Filesystem, app configuration and account credentials may still be shared.

The --connect relay restores the stdio connection after unexpected worker loss. It repeats only the legacy handshake. In-flight requests fail with an explicit interruption error and are never replayed. The relay reports known interrupted task IDs on stderr. Inspect turn/list and turn/result, then explicitly recreate any subscriptions and monitors. A failed handshake or repeated disconnects can terminate the relay. A worker crash still interrupts every in-flight job in that profile. The plain stdio and --attach commands keep their original lifetimes.

For manual operation run `aai-gateway --daemon work` as a separate supervised process. Configure each trusted MCP client with command `aai-gateway` and arguments `["--attach","work"]`. Use separate profiles for independent task namespaces. A profile shares tasks and approval authority among clients with access to that OS account. It is not a multi-tenant authentication system. App configuration is still shared. A worker uses the environment present at startup.

The owner-only directory `~/.aai-gateway/workers/work/` contains a Unix socket and a SQLite task journal. Output may contain sensitive data. The journal records events and snapshots, coalescing progress at one-second intervals. Completed turns expire after seven days with hourly cleanup. Client disconnect leaves the worker running. A worker crash closes live ACP connections. Session registrations persist. On restart, unfinished checkpoints become `failed` with `worker_interrupted`. Inspect partial output and external effects before starting a new session. Commands are never automatically replayed. Use `turn/list` and `turn/result` after reconnect. Default stdio mode has no persistent task journal and stops with its client.

### Service operations

Use the same profile for all commands below. Without a name, service commands use `work`. A worker inherits the environment of the first launcher. Set the channel or webhook configuration there. A later connection cannot replace those settings. The relay requires a live client to deliver channel messages. No service can wake a host that ignores them.

| Command | Behavior |
|---|---|
| `aai-gateway service list` | Discover running profiles, connections, active task ownership and interrupted IDs without starting workers |
| `aai-gateway service start work` | Start detached or report the running instance |
| `aai-gateway service status work` | Report PID, version, CLI mismatch, client count, retained tasks and active tasks |
| `aai-gateway service stop work` | Refuse to stop while any clients or active tasks remain |
| `aai-gateway service restart work` | Stop when idle and launch the invoking CLI |
| `aai-gateway service upgrade work` | Switch an idle worker to the invoking CLI version. Install or select that package version first. This does not download packages or change login registration. |
| `aai-gateway service install work --dry-run` | Preview the macOS LaunchAgent or Linux user systemd unit. Remove the flag to enable startup at the next login. Use a stable installation path. Only PATH is copied into the file. |
| `aai-gateway service uninstall work` | Remove future login startup. The active process keeps running. |
| `aai-gateway service logs work taskId=ID` | Query audit records. Combine exact filters for taskId, watchId, sessionId, client and connectionId. |

A 2.0 worker has no management socket. Use `--attach` to finish its tasks before retiring it. When a newer client detects a version mismatch it warns on stderr and leaves the existing worker running. Login startup and automatic connection are independent. The latter starts a missing process on demand, including after a crash.

### Background review and audit

Example for a previously created idle Codex session with a channel listener enabled on the host and worker

```json
{"app":"codex","tool":"turn/start","args":{"sessionId":"<session>","prompt":[{"type":"text","text":"Run the tests"}],"approvalPolicy":"parent","background":true,"notification":{"mode":"channel","events":["input_required","completed","failed","cancelled"]}}}
```

Changing approvalPolicy on turn/start changes the Codex session mode and persists. The adapter must acknowledge it before execution. Use `reviewRoute: "parent"` with automatic review to route any permission requests that the adapter actually forwards. A Guardian timeout alone does not provide an actionable permission ID. The gateway never approves or replays a command on that basis. If no request arrives, inspect results and switch the idle session to parent review for the next authorized action.

Worker files live in `~/.aai-gateway/logs/PROFILE/` and direct stdio logs in `logs/stdio-PID/`. The audit files `tasks.jsonl` and `approvals.jsonl` omit command bodies, prompt text and review rationales. Protect and archive these files locally. The operational gateway.log and SQLite journal may contain sensitive downstream errors or results. Client names are self-reported. A parent decision identifies the designated tool route. A native form is recorded as via=form and reviewer=unknown because the gateway cannot establish who submitted it. Gateway expiry is recorded as timeout. Structured Codex Guardian updates record the auto verdict, timing when both events exist and attempt number for identical actions in one turn. A later success retains the count in reviewTimeouts. Error messages mentioning review timeouts are diagnostic hints only.

### Reconnection and recovery

1. Use `turn/list` for the app and read `turn/result`. To claim an active task call `turn/takeover` with `{"taskId":"…","notification":{"mode":"auto"}}`. Read any returned pending inputs immediately. Channel delivery and approval responses move to the claiming connection. Previously issued native subscriptions may still observe the task. Another trusted connection can take over again.
2. For a failed `worker_interrupted` task inspect partial results and external effects first. Create a fresh session with the intended project and approval policy. Submit `turn/resume` with `{"taskId":"…","sessionId":"<new session>","reviewed":true,"prompt":[{"type":"text","text":"Check the current files and run only the remaining tests."}]}`.
3. The returned task has a new ID and a `resumedFrom` link. The original remains failed. The gateway accepts one continuation per retained interrupted task. It never injects old text or recreates a lost ACP conversation. Provide the necessary context in the new prompt.

### Imported skills

Import copies the source unchanged. At read time the gateway explains how to resolve each tool on the current host. Directly installed tools use their native schemas. Gateway tools use the app guide and `aai:exec`. A mixed installation can use both routes for different tools. Never duplicate a side effect across routes. Pass `raw: true` to the skill's `read` operation to omit guidance.
