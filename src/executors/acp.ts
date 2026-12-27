import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import {
  TaskEvents,
  delivery,
  legacy,
  retentionMs,
  terminal,
  type Delivery,
  type TaskStatus,
} from '../core/task-events.js';
import { AaiError } from '../errors/errors.js';
import { SessionRegistry, recoveryMethod, type SessionRecord } from '../storage/acp-sessions.js';
import type { AppCapabilities } from '../types/capabilities.js';
import type {
  AcpAgentConfig,
  AcpExecutorConfig,
  DetailedCapability,
  ExecutionResult,
} from '../types/index.js';
import { audit, actor, type Actor } from '../utils/audit.js';
import { logger } from '../utils/logger.js';
import { validateArgs, formatValidationErrors } from '../utils/schema-validator.js';
import { AAI_GATEWAY_NAME, AAI_GATEWAY_VERSION } from '../version.js';

import { acpToolSchemas, CODEX_APPROVAL_MODES } from './acp-tool-schemas.js';
import type { ExecutionObserver, TaskCapableExecutor } from './events.js';

interface PendingRequest {
  appId: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  timeoutMs?: number;
  method: string;
  sessionId?: string;
}

type AcpContentBlock = Record<string, unknown> & { type: string };

function timeout(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 && value <= 2147483647 ? value : fallback;
}

interface GatewayTurnError {
  code: string;
  message: string;
  /** The downstream JSON-RPC error's `data`, verbatim: agents put the real cause here. */
  data?: unknown;
}

interface GatewayPermissionOption {
  kind?: string;
  id: string;
  label: string;
}

interface GatewayPermissionRequest {
  permissionId: string;
  title: string;
  description?: string;
  options: GatewayPermissionOption[];
}

interface PendingPermissionRequest extends GatewayPermissionRequest {
  requestedAt?: number;
  appId: string;
  turnId: string;
  sessionId: string;
  downstreamRequestId: number | string;
}

interface PromptTurnState {
  owner?: Actor;
  takeover?: boolean;
  reviewRoute?: 'parent' | 'native';
  policy?: string;
  resumedFrom?: string;
  diagnostic?: string;
  reviews?: Map<string, { start: number; action?: string; attempt: number; closed: boolean }>;
  reviewTimeouts?: number;
  appId: string;
  turnId: string;
  sessionId: string;
  promptMessageId: string;
  trackedMessageIds: Set<string>;
  startedAt?: number;
  outputText: string;
  outputMode?: 'none' | 'final' | 'full';
  lastReplyId?: string;
  lastReply?: AcpContentBlock[];
  replyChars?: number;
  finalPhase?: boolean;
  content: AcpContentBlock[];
  pendingContent: AcpContentBlock[];
  status: TaskStatus;
  createdAt: number;
  sequence: number;
  delivery: Delivery;
  deltas: AcpContentBlock[];
  lastProgress?: number;
  truncated?: boolean;
  message?: string;
  error?: GatewayTurnError;
  stopReason?: string | null;
  permissionRequests: GatewayPermissionRequest[];
  waiters: Set<() => void>;
  cleanupTimer?: NodeJS.Timeout;
  inactivityTimer?: NodeJS.Timeout;
  permissionTimer?: NodeJS.Timeout;
  drainTimer?: NodeJS.Timeout;
  finishedAsCancelOrTimeout?: boolean;
  lastTouchedAt: number;
  lastUpdateAt: number;
  params: Record<string, unknown>;
  awaitingDownstreamResponse?: boolean;
  finishedAt?: number;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown;
}

type JsonRpcMessage = JsonRpcResponse | JsonRpcNotification | JsonRpcRequest;

interface ProcessState {
  proc: ChildProcess;
  buffer: string;
  initialized: boolean;
  initializeResult?: Record<string, unknown>;
}

const ACP_INITIALIZE_TIMEOUT_MS = 30000;
const ACP_SESSION_TIMEOUT_MS = 30000;
const ACP_POLL_WAIT_MS = 30000;
const ACP_TURN_INACTIVITY_TIMEOUT_MS = timeout('AAI_TURN_IDLE_MS', 600000);
const ACP_MAX_OUTPUT_CHARS = 200_000;
const ACP_PERMISSION_TIMEOUT_MS = timeout('AAI_PERMISSION_MS', 300000);
const ACP_TURN_TRANSITION_DELAY_MS = 2_000;
const ACP_EMPTY_TURN_THRESHOLD_MS = 1_000;

function toToolSchemaReference(schema: {
  name: string;
  inputSchema: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    name: schema.name,
    inputSchema: schema.inputSchema,
  };
}

/**
 * Validate arguments against ACP tool schema
 */
function validateAcpArgs(appId: string, tool: string, args: Record<string, unknown>): void {
  const schema = acpToolSchemas(appId).find((s) => s.name === tool);
  if (!schema) {
    return; // No schema defined for this tool
  }

  const result = validateArgs(args, schema.inputSchema);
  if (!result.valid) {
    if (tool === 'turn/resume') {
      const fields = result.errors.map(({ path }) =>
        path === 'reviewed' ? 'reviewed=true (after verifying side effects)' : path
      );
      throw new AaiError('INVALID_PARAMS', 'turn/resume: missing or invalid ' + fields.join(', '), {
        code: 'invalid_params',
      });
    }
    const errorMessage = `参数校验失败 for '${tool}'\n${formatValidationErrors(result)}`;
    throw new AaiError('INVALID_PARAMS', errorMessage, {
      schema: toToolSchemaReference(schema),
      validationErrors: result.errors,
    });
  }
}

/**
 * ACP Executor implementation
 *
 * Implements unified Executor interface for ACP agents.
 */
export class AcpExecutor implements TaskCapableExecutor {
  readonly protocol = 'acp-agent';
  readonly events = new TaskEvents();
  readonly recovered = new Map<string, Record<string, unknown>>();
  private initializing = new Map<string, Promise<unknown>>();
  private states = new Map<string, ProcessState>();
  private pendingRequests = new Map<string, PendingRequest>();
  private promptTurns = new Map<string, PromptTurnState>();
  private pendingPermissionRequests = new Map<string, PendingPermissionRequest>();
  private activeTurnIdsBySession = new Map<string, string>();
  private trackedTurnIdsBySessionAndMessage = new Map<string, string>();
  private queuedTurnIdsBySession = new Map<string, string[]>();
  private coolingDown = new Set<string>();
  private changingModes = new Set<string>();
  private policies = new Map<string, string>();
  readonly sessions = new SessionRegistry();
  private restoring = new Map<string, Promise<void>>();
  private sessionOwners = new Map<string, string>();
  private requestId = 0;
  private turnCleanupInterval?: NodeJS.Timeout;

  constructor(private readonly pollWaitMs = ACP_POLL_WAIT_MS) {}

  async connect(appId: string, config: AcpAgentConfig & AcpExecutorConfig): Promise<void> {
    await this.ensureInitialized(appId, config);
  }

  async disconnect(appId: string): Promise<void> {
    this.stop(appId);
  }

  /**
   * Load app-level capabilities with full tool schemas
   * ACP tools are hardcoded
   */
  async loadAppCapabilities(
    appId: string,
    _config: AcpAgentConfig & AcpExecutorConfig
  ): Promise<AppCapabilities> {
    const tools = acpToolSchemas(appId).map((schema) => ({
      name: schema.name,
      description: schema.description ?? '',
      inputSchema: schema.inputSchema ?? { type: 'object' as const, properties: {} },
      outputSchema: schema.outputSchema,
    }));

    return { title: 'ACP Agent', tools };
  }

  async execute(
    appId: string,
    config: AcpAgentConfig & AcpExecutorConfig,
    operation: string,
    args: Record<string, unknown>
  ): Promise<ExecutionResult> {
    return this.executeInternal(appId, config, operation, args);
  }

  async executeWithObserver(
    appId: string,
    config: AcpAgentConfig & AcpExecutorConfig,
    operation: string,
    args: Record<string, unknown>,
    _observer: ExecutionObserver
  ): Promise<ExecutionResult> {
    return this.executeInternal(appId, config, operation, args);
  }

  private async executeInternal(
    appId: string,
    config: AcpAgentConfig & AcpExecutorConfig,
    operation: string,
    args: Record<string, unknown>
  ): Promise<ExecutionResult> {
    try {
      if (operation.startsWith('turn/') && args.taskId !== undefined) {
        if (args.turnId !== undefined && args.turnId !== args.taskId)
          throw new Error('Conflicting turnId and taskId');
        args = { ...args, turnId: args.taskId };
      }
      validateAcpArgs(appId, operation, args);
      if (operation === 'turn/start') assertPromptInput(args);
      if (operation === 'session/new' && appId !== 'codex' && args.approvalPolicy !== undefined) {
        throw new AaiError('INVALID_PARAMS', 'approvalPolicy is only supported for Codex sessions');
      }
      if (operation === 'session/list')
        return { success: true, data: await this.listSessions(appId, config) };
      if (['session/status', 'session/forget', 'session/resume'].includes(operation)) {
        const id = requireSessionId(args);
        const record = this.sessions.get(id);
        if (!record || record.app !== appId) throw this.sessionMissing();
        if (operation === 'session/forget') {
          if (
            this.restoring.has(id) ||
            this.changingModes.has(id) ||
            this.activeTurnIdsBySession.has(id) ||
            this.coolingDown.has(id) ||
            this.queuedTurnIdsBySession.get(id)?.length
          )
            throw Error('Only an idle session can be forgotten');
          this.sessions.forget(id);
          this.sessionOwners.delete(id);
          this.policies.delete(id);
          audit('tasks', {
            ...actor.getStore(),
            event: 'session_forgotten',
            app: appId,
            sessionId: id,
          });
          return { success: true, data: { sessionId: id, forgotten: true } };
        }
        if (operation === 'session/resume') await this.restoreSession(record, config, true);
        return { success: true, data: this.sessionStatus(this.sessions.get(id) ?? record) };
      }
      if (operation === 'turn/list') {
        const tasks = [...this.promptTurns.values()]
          .filter((t) => t.appId === appId)
          .map((t) => this.summary(t));
        for (const t of this.recovered.values())
          if (t.app === appId) tasks.push(this.summaryFromArchive(t));
        return {
          success: true,
          data: { tasks: tasks.filter((t) => !args.sessionId || args.sessionId === t.sessionId) },
        };
      }
      if (
        [
          'turn/poll',
          'turn/status',
          'turn/watch',
          'turn/takeover',
          'turn/result',
          'turn/wait',
          'turn/respondPermission',
          'turn/cancel',
        ].includes(operation)
      ) {
        const id = requireTurnId(args);
        const task = this.snapshot(id, operation === 'turn/result', args.outputMode);
        if (!task || task.app !== appId) throw new Error('Unknown task for this app');
        if (operation === 'turn/watch') {
          const until = args.until ?? ['input_required', 'completed', 'failed', 'cancelled'];
          if (
            !Array.isArray(until) ||
            !until.length ||
            until.some((s) => !['input_required', 'completed', 'failed', 'cancelled'].includes(s))
          )
            throw Error('Invalid watch statuses');
          return { success: true, data: { ...task, watchMode: 'poll' } };
        }
        if (operation === 'turn/takeover') {
          const t = this.getPromptTurn(id);
          const owner = actor.getStore();
          if (!owner || terminal(t.status)) throw Error('Only an active task can be taken over');
          if (args.notification !== undefined) t.delivery = delivery(args.notification);
          t.owner = owner;
          t.takeover = true;
          audit('tasks', {
            ...owner,
            taskId: id,
            sessionId: t.sessionId,
            app: appId,
            event: 'takeover',
          });
          return { success: true, data: this.snapshot(id) };
        }
        if (operation === 'turn/status' || operation === 'turn/result')
          return { success: true, data: task };
        if (!this.promptTurns.has(id)) {
          if (operation === 'turn/wait')
            return {
              success: true,
              data: {
                ...this.snapshot(id, true, args.outputMode),
                waitReason: 'terminal',
                waitedMs: 0,
              },
            };
          if (operation === 'turn/poll') {
            const saved = this.recovered.get(id)!;
            const cursor = args.cursor;
            if (
              cursor !== undefined &&
              (typeof cursor !== 'number' ||
                !Number.isSafeInteger(cursor) ||
                cursor < 0 ||
                cursor > Number(saved.cursor))
            )
              throw new Error('Invalid cursor');
            const content =
              typeof cursor === 'number'
                ? (saved.deltas as AcpContentBlock[]).slice(cursor)
                : saved.pendingContent;
            if (cursor === undefined) saved.pendingContent = [];
            return { success: true, data: { ...task, content } };
          }
          throw new Error('Archived task is no longer active');
        }
      } else if (operation === 'turn/start' || operation === 'session/set_mode') {
        const id = requireSessionId(args);
        if (!this.sessionOwners.has(id)) {
          const record = this.sessions.get(id);
          // An unregistered ID may be a conversation the adapter already stores, such as
          // one started outside the gateway. Only turn/start adopts it; set_mode needs a
          // registration so that it cannot change a foreign session by its ID alone.
          if (record && record.app !== appId) throw this.sessionMissing();
          if (!record && operation !== 'turn/start') throw this.sessionMissing();
          await this.restoreSession(
            record ?? (await this.externalSession(appId, id, config)),
            config,
            false,
            !record
          );
          // Another app may have registered this ID while the adapter was being asked.
          if (this.sessionOwners.get(id) !== appId) throw this.sessionMissing();
        }
      } else if (operation !== 'turn/resume') {
        await this.ensureInitialized(appId, config);
      }

      if (operation === 'turn/wait') {
        return {
          success: true,
          data: await this.waitForPromptTurn(appId, requireTurnId(args), args, true),
        };
      }
      if (operation === 'prompt') {
        throw new AaiError(
          'INVALID_PARAMS',
          'ACP tool "prompt" has been removed. Call "session/new" first, then call "turn/start" with the returned sessionId.'
        );
      }

      if (operation === 'session/new') {
        return { success: true, data: await this.handleSessionNewRequest(appId, args) };
      }

      if (
        appId === 'codex' &&
        (operation === 'session/set_mode' ||
          operation === 'turn/start' ||
          operation === 'turn/resume') &&
        typeof args.sessionId === 'string' &&
        this.changingModes.has(args.sessionId)
      ) {
        throw new AaiError('INVALID_PARAMS', 'Wait for the Codex mode change to finish');
      }

      if (appId === 'codex' && operation === 'session/set_mode') {
        const sessionId = requireSessionId(args);
        return { success: true, data: await this.changeCodexMode(sessionId, String(args.modeId)) };
      }

      if (operation === 'session/prompt') {
        throw new AaiError(
          'INVALID_PARAMS',
          'ACP tool "session/prompt" is not exposed by AAI Gateway. Call "session/new" first, then call "turn/start" and poll with "turn/poll".'
        );
      }

      if (operation === 'turn/resume') {
        const source = requireTurnId(args);
        const old = this.recovered.get(source);
        if (
          old?.app !== appId ||
          (old?.error as GatewayTurnError)?.code !== 'worker_interrupted' ||
          args.reviewed !== true
        )
          throw Error('Review the interrupted task and its side effects before explicit recovery');
        const sessionId = requireSessionId(args);
        if (this.sessionOwners.get(sessionId) !== appId || sessionId === old.sessionId)
          throw Error('Create a new session for recovery');
        if (this.resumedTaskIds().has(source)) throw Error('Task already resumed');
        return { success: true, data: await this.handleTurnStartRequest(appId, args, source) };
      }
      if (operation === 'turn/start') {
        return { success: true, data: await this.handleTurnStartRequest(appId, args) };
      }

      if (operation === 'turn/poll') {
        return { success: true, data: await this.handleTurnPollRequest(appId, args) };
      }

      if (operation === 'turn/respondPermission') {
        return { success: true, data: await this.handleTurnRespondPermissionRequest(appId, args) };
      }

      if (operation === 'turn/cancel') {
        return { success: true, data: await this.handleTurnCancelRequest(appId, args) };
      }

      const normalized = await this.normalizeOperation(appId, operation, args);
      const data = await this.sendRequest(
        appId,
        normalized.method,
        normalized.params,
        normalized.timeoutMs
      );
      return { success: true, data };
    } catch (err) {
      if (err instanceof AaiError) {
        return {
          success: false,
          error: err.message,
          ...(err.data ?? {}),
        };
      }

      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async health(appId: string): Promise<boolean> {
    const state = this.states.get(appId);
    return !!state?.initialized;
  }

  // Legacy methods for backward compatibility

  async inspect(
    appId: string,
    config: AcpAgentConfig & AcpExecutorConfig
  ): Promise<DetailedCapability> {
    const initialize = (await this.ensureInitialized(appId, config)) as Record<string, unknown>;
    return {
      title: 'ACP Agent Details',
      body: JSON.stringify(initialize, null, 2),
    };
  }

  async executeLegacy(
    appId: string,
    config: AcpAgentConfig & AcpExecutorConfig,
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    await this.ensureInitialized(appId, config);
    return this.sendRequest(appId, method, params, 0);
  }

  stop(appId: string): void {
    const state = this.states.get(appId);
    if (!state) return;
    state.proc.kill();
    this.states.delete(appId);
    this.clearPromptTurnsForLocal(appId);
  }

  /** Kill every spawned agent process. Called when the gateway shuts down. */
  stopAll(): void {
    this.unscheduleTurnCleanup();
    for (const appId of [...this.states.keys()]) {
      logger.info({ appId }, 'Stopping ACP agent on gateway shutdown');
      this.stop(appId);
    }
  }

  private async ensureInitialized(
    appId: string,
    config: AcpAgentConfig & AcpExecutorConfig
  ): Promise<unknown> {
    const pending = this.initializing.get(appId);
    if (pending) return pending;
    const ready = this.initializeAgent(appId, config);
    this.initializing.set(appId, ready);
    try {
      return await ready;
    } finally {
      this.initializing.delete(appId);
    }
  }

  private async initializeAgent(
    appId: string,
    config: AcpAgentConfig & AcpExecutorConfig
  ): Promise<unknown> {
    const state = this.states.get(appId);
    if (state?.initialized && state.initializeResult) {
      return state.initializeResult;
    }

    if (state) {
      state.proc.kill();
      this.states.delete(appId);
    }

    logger.debug({ appId, argCount: config.args?.length }, 'ACP initialize started');

    const env = { ...process.env, ...config.env };
    delete env.AAI_TASK_WEBHOOK_TOKEN;
    delete env.AAI_TASK_WEBHOOK_URL;
    const proc = spawn(config.command, config.args ?? [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: config.cwd,
      env,
    });

    const nextState: ProcessState = {
      proc,
      buffer: '',
      initialized: false,
    };
    this.states.set(appId, nextState);

    proc.stdout?.on('data', (data: Buffer) => {
      if (this.states.get(appId) === nextState) this.handleMessage(appId, data.toString());
    });

    proc.stderr?.on('data', (data: Buffer) => {
      logger.debug({ appId, stderrBytes: data.length }, 'ACP agent stderr');
    });

    const stopped = (): void => {
      if (this.states.get(appId) !== nextState) return;
      this.states.delete(appId);
      this.clearPromptTurnsForLocal(appId);
    };
    proc.once('exit', stopped);
    proc.once('error', stopped);

    const initializeResult = await this.sendRequest(
      appId,
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: AAI_GATEWAY_NAME,
          title: 'AAI Gateway',
          version: AAI_GATEWAY_VERSION,
        },
      },
      ACP_INITIALIZE_TIMEOUT_MS
    );

    nextState.initialized = true;
    nextState.initializeResult = initializeResult as Record<string, unknown>;
    logger.debug({ appId }, 'ACP initialize completed');
    return initializeResult;
  }

  private async normalizeOperation(
    _appId: string,
    operation: string,
    args: Record<string, unknown>
  ): Promise<{ method: string; params: Record<string, unknown>; timeoutMs: number }> {
    return {
      method: operation,
      params: args,
      timeoutMs: 0,
    };
  }

  private sessionMissing(external = false): AaiError {
    return new AaiError(
      'NOT_FOUND',
      external
        ? 'The adapter has no session with this sessionId. Check session/list and use an existing sessionId, or call session/new. No task was created.'
        : 'Session not found or unavailable on this worker. Call session/new and use the new sessionId. No task was created.',
      { code: 'session_not_found' }
    );
  }

  private sessionStatus(r: SessionRecord): Record<string, unknown> {
    const status =
      this.sessionOwners.get(r.sessionId) === r.app
        ? 'online'
        : this.restoring.has(r.sessionId)
          ? 'restoring'
          : r.missing
            ? 'missing'
            : ['load', 'resume'].includes(r.recovery)
              ? 'recoverable'
              : 'unavailable';
    return { ...r, status };
  }

  private async restoreSession(
    r: SessionRecord,
    config: AcpAgentConfig & AcpExecutorConfig,
    explicit: boolean,
    external = false
  ): Promise<void> {
    const id = r.sessionId;
    if (this.sessionOwners.get(id) === r.app) return;
    // The registry is shared across apps: another app may have registered this ID while the
    // adapter was being asked whether it stores the session.
    const registered = this.sessions.get(id);
    if (registered && registered.app !== r.app) throw this.sessionMissing();
    const pending = this.restoring.get(id);
    if (pending) return pending;
    if (
      r.recovery === 'external_config' ||
      (!explicit && (r.recovery === 'unsupported' || r.missing))
    )
      throw this.sessionMissing();
    const opening = this.openStoredSession(r, config, external);
    this.restoring.set(id, opening);
    try {
      await opening;
    } finally {
      this.restoring.delete(id);
    }
  }

  // Conversations the adapter stores itself, e.g. started from the Codex CLI or desktop app.
  // The adapter is the source of truth for their working directory.
  private async adapterSessions(
    appId: string,
    config: AcpAgentConfig & AcpExecutorConfig
  ): Promise<Array<{ sessionId: string; cwd: string; title?: string }>> {
    const init = (await this.ensureInitialized(appId, config)) as {
      agentCapabilities?: { sessionCapabilities?: { list?: unknown } };
    } | null;
    if (!init?.agentCapabilities?.sessionCapabilities?.list) return [];
    // session/list is cursor-paginated; follow every page so older conversations stay continuable.
    const out: Array<{ sessionId: string; cwd: string; title?: string }> = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const listed = (await this.sendRequest(
        appId,
        'session/list',
        cursor ? { cursor } : {},
        ACP_SESSION_TIMEOUT_MS
      )) as {
        sessions?: Array<{ sessionId?: unknown; cwd?: unknown; title?: unknown }>;
        nextCursor?: unknown;
      } | null;
      for (const s of listed?.sessions ?? []) {
        if (
          typeof s.sessionId === 'string' &&
          s.sessionId &&
          typeof s.cwd === 'string' &&
          s.cwd &&
          !seen.has(s.sessionId)
        ) {
          seen.add(s.sessionId);
          out.push({
            sessionId: s.sessionId,
            cwd: s.cwd,
            title: typeof s.title === 'string' ? s.title : undefined,
          });
        }
      }
      cursor = typeof listed?.nextCursor === 'string' && listed.nextCursor ? listed.nextCursor : undefined;
      if (!cursor) break;
    }
    return out;
  }

  private async listSessions(
    appId: string,
    config: AcpAgentConfig & AcpExecutorConfig
  ): Promise<{ sessions: Record<string, unknown>[] }> {
    const registered = this.sessions.list(appId).map((r) => this.sessionStatus(r));
    let external: Array<{ sessionId: string; cwd: string; title?: string }> = [];
    try {
      const known = new Set(registered.map((r) => r.sessionId));
      external = (await this.adapterSessions(appId, config)).filter((s) => !known.has(s.sessionId));
    } catch (err) {
      logger.debug({ appId, err }, 'ACP session/list unavailable');
    }
    return {
      sessions: [
        ...registered,
        ...external.map((s) => ({
          ...s,
          status: 'external',
          note: 'Stored by the agent itself. Pass this sessionId to turn/start to continue it.',
        })),
      ],
    };
  }

  // A session ID the caller already holds but this worker has not registered. The adapter
  // is the source of truth: only an ID it lists may be adopted, which rules out IDs the
  // caller merely guessed and that happen to be resumable.
  private async externalSession(
    appId: string,
    sessionId: string,
    config: AcpAgentConfig & AcpExecutorConfig
  ): Promise<SessionRecord> {
    // Do not start (or restart) an adapter just to validate an unknown ID; session/list does
    // that and returns the IDs the adapter actually stores.
    if (!this.states.get(appId)?.initialized) throw this.sessionMissing();
    const stored = (await this.adapterSessions(appId, config)).find((s) => s.sessionId === sessionId);
    if (!stored) throw this.sessionMissing(true);
    const now = new Date().toISOString();
    return {
      app: appId,
      sessionId,
      cwd: stored.cwd,
      createdAt: now,
      lastUsedAt: now,
      recovery: 'resume',
    };
  }

  // Adapters answer a stored session that does not exist with ACP -32002 (Resource not found).
  // `rpcCode` is set when the adapter error reaches us directly; `downstream.code` when the
  // error was already wrapped by openStoredSession.
  private adapterSessionMissing(err: unknown): boolean {
    const data = err instanceof AaiError ? err.data : undefined;
    if ((data as { code?: string })?.code === 'session_not_found') return true;
    const direct = (data as { rpcCode?: unknown })?.rpcCode;
    if (direct === -32002) return true;
    const downstream = (data as { downstream?: { code?: unknown } })?.downstream;
    return downstream?.code === -32002;
  }

  private async openStoredSession(
    r: SessionRecord,
    config: AcpAgentConfig & AcpExecutorConfig,
    external = false
  ): Promise<void> {
    const { app, sessionId, cwd, modeId } = r;
    const log = { ...actor.getStore(), app, sessionId };
    try {
      const init = await this.ensureInitialized(app, config);
      const method = recoveryMethod(init as Record<string, unknown>);
      if (method !== 'resume' && method !== 'load') throw this.sessionMissing();
      // No live owner is registered yet, so historical session/update events cannot enter a turn.
      const opened = (await this.sendRequest(
        app,
        'session/' + method,
        { sessionId, cwd, mcpServers: [] },
        ACP_SESSION_TIMEOUT_MS
      )) as { sessionId?: string; modes?: { currentModeId?: string } } | null;
      if (opened?.sessionId !== undefined && opened.sessionId !== sessionId)
        throw Error('Adapter returned a different session');
      if (external) audit('tasks', { ...log, event: 'session_adopted', method });
      if (modeId && (app === 'codex' || opened?.modes?.currentModeId !== modeId))
        await this.sendRequest(
          app,
          'session/set_mode',
          { sessionId, modeId },
          ACP_SESSION_TIMEOUT_MS
        );
      this.sessions.save({
        ...r,
        recovery: method,
        missing: false,
        lastUsedAt: new Date().toISOString(),
      });
      this.sessionOwners.set(sessionId, app);
      if (r.approvalPolicy) this.policies.set(sessionId, r.approvalPolicy);
      audit('tasks', { ...log, event: 'session_restored', method });
    } catch (err) {
      const data = err instanceof AaiError ? err.data : undefined;
      const code = (data as { code?: string })?.code;
      const missing =
        code === 'session_not_found' ||
        code === 'thread_not_found' ||
        this.adapterSessionMissing(err);
      // An external ID that the adapter does not know stays unregistered.
      if (missing && !external) this.sessions.save({ ...r, missing: true });
      audit('tasks', { ...log, event: 'session_restore_failed', missing });
      throw new AaiError(
        'EXECUTION_ERROR',
        'Session recovery failed. No task was created. ' +
          (err instanceof Error ? err.message : String(err)),
        {
          code: missing ? 'session_not_found' : 'session_restore_failed',
          ...(external ? { external: true } : {}),
          downstream: data,
        }
      );
    }
  }

  private async handleSessionNewRequest(
    appId: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const normalizedArgs = normalizeSessionNewArgs(args);

    const created = (await this.sendRequest(
      appId,
      'session/new',
      normalizedArgs,
      ACP_SESSION_TIMEOUT_MS
    )) as { sessionId?: unknown };

    const sessionId =
      typeof created?.sessionId === 'string' && created.sessionId.length > 0
        ? created.sessionId
        : null;

    if (!sessionId) {
      throw new AaiError('INTERNAL_ERROR', 'ACP session/new did not return a sessionId');
    }

    const existing = this.sessions.get(sessionId);
    if ((existing && existing.app !== appId) || this.restoring.has(sessionId))
      throw Error('Duplicate registered session ID');
    // Never return a usable session until the requested review mode is acknowledged.
    if (appId === 'codex' && args.approvalPolicy !== undefined) {
      const modeId = CODEX_APPROVAL_MODES[args.approvalPolicy as keyof typeof CODEX_APPROVAL_MODES];
      await this.sendRequest(
        appId,
        'session/set_mode',
        { sessionId, modeId },
        ACP_SESSION_TIMEOUT_MS
      );
    }

    const now = new Date().toISOString();
    const modeId = (created as { modes?: { currentModeId?: string } }).modes?.currentModeId;
    this.sessions.save({
      app: appId,
      sessionId,
      cwd: String(normalizedArgs.cwd),
      createdAt: now,
      lastUsedAt: now,
      approvalPolicy: args.approvalPolicy as string | undefined,
      modeId: args.approvalPolicy
        ? CODEX_APPROVAL_MODES[args.approvalPolicy as keyof typeof CODEX_APPROVAL_MODES]
        : modeId,
      recovery: (normalizedArgs.mcpServers as unknown[]).length
        ? 'external_config'
        : recoveryMethod(this.states.get(appId)?.initializeResult),
    });
    this.sessionOwners.set(sessionId, appId);
    if (appId === 'codex' && args.approvalPolicy)
      this.policies.set(sessionId, String(args.approvalPolicy));

    return {
      sessionId,
      promptCapabilities: extractPromptCapabilities(
        this.states.get(appId)?.initializeResult ?? null
      ),
    };
  }

  private async changeCodexMode(sessionId: string, modeId: string): Promise<unknown> {
    const appId = 'codex';
    if (
      this.sessionOwners.get(sessionId) !== appId ||
      this.activeTurnIdsBySession.has(sessionId) ||
      this.coolingDown.has(sessionId)
    ) {
      throw new AaiError('INVALID_PARAMS', 'Select an idle Codex session owned by this gateway');
    }
    this.changingModes.add(sessionId);
    try {
      const data = await this.sendRequest(
        appId,
        'session/set_mode',
        { sessionId, modeId },
        ACP_SESSION_TIMEOUT_MS
      );
      this.policies.set(
        sessionId,
        modeId === 'agent' ? 'auto' : modeId === 'workspace-write' ? 'parent' : 'read-only'
      );
      const record = this.sessions.get(sessionId);
      if (record)
        this.sessions.save({ ...record, modeId, approvalPolicy: this.policies.get(sessionId) });
      return data;
    } finally {
      this.changingModes.delete(sessionId);
    }
  }

  private async handleTurnStartRequest(
    appId: string,
    args: Record<string, unknown>,
    resumedFrom?: string
  ): Promise<unknown> {
    assertPromptInput(args);
    const sessionId = requireSessionId(
      args,
      'ACP turn/start requires args.sessionId. Call session/new first, then pass the returned sessionId to turn/start.'
    );
    const owner = this.sessionOwners.get(sessionId);
    if (!owner) throw this.sessionMissing();
    if (owner !== appId) throw new Error('Session belongs to another app');
    const notify = delivery(args.notification);
    const requested = args.approvalPolicy;
    if (
      requested !== undefined &&
      (appId !== 'codex' || (requested !== 'auto' && requested !== 'parent') || resumedFrom)
    )
      throw Error('Choose auto or parent on a Codex session or turn/start');
    const policy = requested ?? this.policies.get(sessionId);
    const route = args.reviewRoute ?? (policy === 'parent' ? 'parent' : 'native');
    if (route !== 'parent' && route !== 'native') throw Error('Invalid reviewRoute');
    if (requested !== undefined && requested !== this.policies.get(sessionId)) {
      await this.changeCodexMode(sessionId, CODEX_APPROVAL_MODES[requested]);
    }
    const record = this.sessions.get(sessionId);
    if (record) this.sessions.save({ ...record, lastUsedAt: new Date().toISOString() });
    return this.startPromptTurn(
      appId,
      sessionId,
      normalizePromptArgs(args, sessionId),
      notify,
      route,
      resumedFrom,
      args.outputMode as PromptTurnState['outputMode']
    );
  }

  private async handleTurnPollRequest(
    appId: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    return this.waitForPromptTurn(appId, requireTurnId(args), args);
  }

  private async handleTurnRespondPermissionRequest(
    _appId: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const turn = this.getPromptTurn(requireTurnId(args));
    const permissionId = requirePermissionId(args);
    if (turn.takeover && turn.owner?.connectionId !== actor.getStore()?.connectionId)
      throw Error('Task was taken over by another connection');
    const pending = this.pendingPermissionRequests.get(permissionId);

    if (pending?.turnId !== turn.turnId) {
      // Permission expired or already resolved — return gracefully instead of throwing
      return {
        turnId: turn.turnId,
        accepted: false,
        reason: terminal(turn.status) ? 'turn_finished' : 'expired',
      };
    }

    const decision = normalizePermissionDecision(args.decision, pending);
    // Claim the request before yielding to another concurrent reviewer.
    this.pendingPermissionRequests.delete(permissionId);
    try {
      await this.sendJsonRpcResult(pending.appId, pending.downstreamRequestId, {
        outcome: decision,
      });
    } catch (err) {
      this.recordDecision(turn, pending, 'unknown', 'delivery_failed', actor.getStore());
      if (!terminal(turn.status)) this.pendingPermissionRequests.set(permissionId, pending);
      throw err;
    }

    const by = actor.getStore();
    this.recordDecision(
      turn,
      pending,
      by?.via === 'tool' && turn.reviewRoute === 'parent' ? 'parent' : 'unknown',
      decision.outcome === 'selected' ? decision.optionId : 'cancelled',
      by
    );
    this.removePendingPermissionRequest(turn, permissionId);
    if (!terminal(turn.status)) {
      // Only transition back to running if no more permissions are pending
      if (turn.permissionRequests.length === 0) {
        turn.status = 'working';
        this.clearPermissionTimer(turn);
      }
      turn.message = 'Permission response sent downstream.';
      turn.lastTouchedAt = Date.now();
      this.recordPromptTurnActivity(turn);
      this.publish(turn);
      this.notifyPromptTurnWaiters(turn);
    }

    return {
      turnId: turn.turnId,
      accepted: true,
    };
  }

  private async handleTurnCancelRequest(
    appId: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const turnId = requireTurnId(args);
    const turn = this.getPromptTurn(turnId);
    const isActiveTurn = this.activeTurnIdsBySession.get(turn.sessionId) === turn.turnId;

    if (terminal(turn.status)) {
      return this.buildTurnCancelResult(turn, false);
    }

    if (!isActiveTurn) {
      this.finishPromptTurn(turn, 'cancelled', undefined, 'cancelled');
      return this.buildTurnCancelResult(turn, true);
    }

    await this.cancelAllPendingPermissionRequests(turn);
    await this.sendNotification(appId, 'session/cancel', { sessionId: turn.sessionId });
    this.finishPromptTurn(turn, 'cancelled', undefined, 'cancelled');
    return this.buildTurnCancelResult(turn, true);
  }

  private async startPromptTurn(
    appId: string,
    sessionId: string,
    params: Record<string, unknown>,
    notify: Delivery = { mode: 'auto' },
    reviewRoute: 'parent' | 'native' = 'native',
    resumedFrom?: string,
    outputMode?: PromptTurnState['outputMode']
  ): Promise<unknown> {
    const turnId = randomUUID();
    const promptMessageId = requireMessageId(params);
    const turn: PromptTurnState = {
      appId,
      turnId,
      sessionId,
      promptMessageId,
      trackedMessageIds: new Set([promptMessageId]),
      outputText: '',
      outputMode,
      content: [],
      pendingContent: [],
      status: 'working',
      createdAt: Date.now(),
      sequence: 0,
      delivery: notify,
      owner: actor.getStore(),
      reviewRoute,
      resumedFrom,
      policy: this.policies.get(sessionId),
      deltas: [],
      permissionRequests: [],
      waiters: new Set(),
      lastTouchedAt: Date.now(),
      lastUpdateAt: Date.now(),
      params,
      message: 'Waiting to start.',
    };
    this.promptTurns.set(turnId, turn);
    this.publish(turn, 'created');
    if (turn.resumedFrom)
      audit('tasks', {
        ...turn.owner,
        event: 'task_resumed',
        taskId: turn.resumedFrom,
        resumedBy: turn.turnId,
        app: turn.appId,
      });
    this.bindMessageIdToTurn(sessionId, promptMessageId, turn);

    const activeTurnId = this.activeTurnIdsBySession.get(sessionId);
    if (activeTurnId || this.coolingDown.has(sessionId)) {
      const queued = this.queuedTurnIdsBySession.get(sessionId) ?? [];
      queued.push(turnId);
      this.queuedTurnIdsBySession.set(sessionId, queued);
      turn.message = 'Waiting for an earlier turn on the same session to finish.';
    } else {
      this.launchPromptTurn(turn);
    }

    return this.summary(turn);
  }

  private launchPromptTurn(turn: PromptTurnState): void {
    turn.status = 'working';
    turn.message = 'Turn started.';
    turn.startedAt = Date.now();
    turn.lastTouchedAt = Date.now();
    this.recordPromptTurnActivity(turn);
    this.activeTurnIdsBySession.set(turn.sessionId, turn.turnId);
    this.publish(turn, 'started');

    try {
      const request = this.sendRequest(turn.appId, 'session/prompt', turn.params, 0);
      void request.then(
        (result) => this.completePromptTurn(turn.turnId, result),
        (error) => this.failPromptTurn(turn.turnId, error)
      );
    } catch (error) {
      this.failPromptTurn(turn.turnId, error);
    }
  }

  private publish(
    turn: PromptTurnState,
    kind: 'created' | 'started' | 'progress' | 'status' = 'status'
  ): void {
    turn.sequence = (turn.sequence ?? 0) + 1;
    if (kind !== 'progress')
      audit('tasks', {
        ...turn.owner,
        taskId: turn.turnId,
        sessionId: turn.sessionId,
        app: turn.appId,
        event: kind,
        status: turn.status,
        sequence: turn.sequence,
        policy: turn.policy,
        reviewRoute: turn.reviewRoute,
        resumedFrom: turn.resumedFrom,
        errorCode: turn.error?.code,
        diagnostic: turn.diagnostic,
      });
    this.events.emit({
      kind,
      taskId: turn.turnId,
      app: turn.appId,
      status: turn.status,
      sequence: turn.sequence,
      delivery: turn.delivery ?? { mode: 'auto' },
    });
  }

  private summary(turn: PromptTurnState): Record<string, unknown> {
    return {
      app: turn.appId,
      taskId: turn.turnId,
      turnId: turn.turnId,
      sessionId: turn.sessionId,
      ...(turn.outputMode ? { outputMode: turn.outputMode } : {}),
      ...(turn.reviewRoute ? { reviewRoute: turn.reviewRoute } : {}),
      ...(turn.resumedFrom ? { resumedFrom: turn.resumedFrom } : {}),
      ...(turn.reviewTimeouts ? { reviewTimeouts: turn.reviewTimeouts } : {}),
      ...(turn.diagnostic ? { diagnostic: turn.diagnostic } : {}),
      status: turn.status,
      state: legacy(turn.status),
      done: terminal(turn.status),
      phase: terminal(turn.status)
        ? 'finished'
        : turn.status === 'input_required'
          ? 'waiting'
          : turn.startedAt
            ? 'executing'
            : 'queued',
      createdAt: new Date(turn.createdAt ?? turn.lastTouchedAt).toISOString(),
      lastUpdatedAt: new Date(turn.finishedAt ?? turn.lastTouchedAt).toISOString(),
      ttlMs: retentionMs,
      pollIntervalMs: 2000,
      sequence: turn.sequence ?? 0,
      cursor: turn.deltas?.length ?? 0,
      ...(turn.truncated ? { truncated: true } : {}),
      ...(turn.message ? { message: turn.message, statusMessage: turn.message } : {}),
      ...(turn.stopReason !== undefined ? { stopReason: turn.stopReason } : {}),
      ...(turn.error ? { error: { ...turn.error } } : {}),
    };
  }

  private summaryFromArchive(t: Record<string, unknown>): Record<string, unknown> {
    const summary = { ...t };
    for (const key of ['content', 'result', 'deltas', 'pendingContent', 'lastReply'])
      delete summary[key];
    return summary;
  }

  notificationOwner(id: string): string | undefined {
    return this.promptTurns.get(id)?.owner?.connectionId;
  }
  private resumedTaskIds(): Set<string> {
    const ids = new Set<string>();
    for (const tasks of [this.promptTurns, this.recovered])
      for (const t of tasks.values()) if (typeof t.resumedFrom === 'string') ids.add(t.resumedFrom);
    return ids;
  }

  counts(): {
    tasks: number;
    active: number;
    interruptedTasks: string[];
    activeTasks: Record<string, unknown>[];
  } {
    const resumed = this.resumedTaskIds();
    const activeTasks = [...this.promptTurns.values()]
      .filter((t) => !terminal(t.status))
      .map((t) => ({
        taskId: t.turnId,
        app: t.appId,
        status: t.status,
        sessionId: t.sessionId,
        connectionId: t.owner?.connectionId,
        client: t.owner?.client,
      }));
    return {
      tasks: this.promptTurns.size + this.recovered.size,
      interruptedTasks: [...this.recovered.values()]
        .filter(
          (t) =>
            !resumed.has(String(t.taskId)) &&
            (t.error as GatewayTurnError | undefined)?.code === 'worker_interrupted'
        )
        .map((t) => String(t.taskId)),
      active: activeTasks.length,
      activeTasks,
    };
  }

  checkpoint(id: string): Record<string, unknown> | undefined {
    const t = this.promptTurns.get(id);
    if (!t) return;
    return {
      ...this.summary(t),
      content: t.content,
      deltas: t.deltas,
      pendingContent: t.pendingContent,
      lastReply: t.lastReply,
    };
  }

  snapshot(id: string, full = false, override?: unknown): Record<string, unknown> | undefined {
    const t = this.promptTurns.get(id);
    const stored = t ?? this.recovered.get(id);
    if (!stored) return;
    const summary: Record<string, unknown> = t
      ? {
          ...this.summary(t),
          ...(t.permissionRequests?.length
            ? { permissionRequests: structuredClone(t.permissionRequests) }
            : {}),
        }
      : this.summaryFromArchive(stored as Record<string, unknown>);
    if (!full) return summary;
    const mode = override ?? stored.outputMode ?? 'full';
    if (override !== undefined) summary.outputMode = mode;
    if (mode === 'none') return summary;
    const blocks = (stored.content ?? []) as AcpContentBlock[];
    if (mode === 'final') {
      if (stored.status !== 'completed') return { ...summary, content: [] };
      const last = stored.lastReply as AcpContentBlock[] | undefined;
      if (last?.length) return { ...summary, content: structuredClone(last) };
      return {
        ...summary,
        content: structuredClone(blocks),
        outputFallbackReason: 'message_boundaries_unavailable',
      };
    }
    const content = blocks.map((b) => ({ ...b }));
    return { ...summary, content, result: { content } };
  }

  private waitForPromptTurn(
    _appId: string,
    turnId: string,
    args: Record<string, unknown> = {},
    keyOnly = false
  ): Promise<unknown> {
    const turn = this.getPromptTurn(turnId);
    const cursor = args.cursor;
    if (
      cursor !== undefined &&
      (typeof cursor !== 'number' ||
        !Number.isSafeInteger(cursor) ||
        cursor < 0 ||
        cursor > turn.deltas.length)
    )
      throw new Error('Invalid cursor');
    const start = performance.now();
    const ms = args.timeoutMs ?? this.pollWaitMs;
    if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0 || ms > 300000)
      throw new Error('timeoutMs must be 0..300000');
    const ready = (): boolean =>
      turn.status !== 'working' ||
      (!keyOnly &&
        (typeof cursor === 'number'
          ? turn.deltas.length > cursor
          : turn.pendingContent.length > 0));
    const read = (): Record<string, unknown> | undefined =>
      keyOnly
        ? {
            ...this.snapshot(turnId, true, args.outputMode),
            waitReason: terminal(turn.status)
              ? 'terminal'
              : turn.status === 'input_required'
                ? 'input_required'
                : 'timeout',
            waitedMs: Math.round(performance.now() - start),
          }
        : this.buildPromptTurnResult(turn, cursor as number | undefined);
    if (ready() || ms === 0) return Promise.resolve(read());
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        turn.waiters.delete(wake);
        resolve(read());
      };
      const wake = (): void => {
        if (ready()) finish();
        else turn.waiters.add(wake);
      };
      const timer = setTimeout(finish, ms);
      turn.waiters.add(wake);
    });
  }

  private buildPromptTurnResult(turn: PromptTurnState, cursor?: number): Record<string, unknown> {
    const content =
      cursor === undefined
        ? this.takePendingTurnContent(turn)
        : turn.deltas.slice(cursor).map((b) => ({ ...b }));
    return {
      ...this.summary(turn),
      ...(turn.permissionRequests?.length
        ? { permissionRequests: structuredClone(turn.permissionRequests) }
        : {}),
      content,
    };
  }

  private buildTurnCancelResult(
    turn: PromptTurnState,
    cancelled: boolean
  ): Record<string, unknown> {
    return {
      ...this.summary(turn),
      accepted: cancelled,
      done: terminal(turn.status),
      state: legacy(turn.status),
    };
  }

  private completePromptTurn(turnId: string, result: unknown): void {
    const turn = this.promptTurns.get(turnId);
    if (!turn) {
      return;
    }

    if (terminal(turn.status)) {
      this.handleSettledPromptResponseAfterLocalFinish(turn);
      return;
    }

    const finalContent = extractResultContent(result);
    if (finalContent.length > 0) {
      this.appendPromptTurnContent(turn, finalContent);
    }

    const stopReason = extractStopReason(result);
    const durationMs = turn.startedAt ? Date.now() - turn.startedAt : 0;

    // Detect empty turns: completed instantly with no output → likely downstream didn't process the prompt
    if (
      stopReason === 'end_turn' &&
      durationMs < ACP_EMPTY_TURN_THRESHOLD_MS &&
      turn.outputText.length === 0
    ) {
      this.finishPromptTurn(turn, 'failed', {
        code: 'empty_turn',
        message: `Turn completed in ${durationMs}ms with no output. The downstream agent may not have processed the prompt (e.g. still cleaning up a previous cancellation).`,
      });
      return;
    }

    const finalState = mapStopReasonToGatewayTurnState(stopReason);
    this.finishPromptTurn(turn, finalState, undefined, stopReason);
  }

  private failPromptTurn(turnId: string, error: unknown): void {
    const turn = this.promptTurns.get(turnId);
    if (!turn) {
      return;
    }

    if (terminal(turn.status)) {
      this.handleSettledPromptResponseAfterLocalFinish(turn);
      return;
    }

    const details = error instanceof AaiError ? JSON.stringify(error.data) : '';
    if (
      /(?:approval|review|permission|审核|审批).{0,64}(?:timed[ _-]?out|timeout|超时)|(?:timed[ _-]?out|timeout).{0,64}(?:approval|review)/i.test(
        String(error) + ' ' + details
      )
    ) {
      turn.diagnostic = 'downstream_review_timeout_reported';
      audit('approvals', {
        ...turn.owner,
        app: turn.appId,
        taskId: turn.turnId,
        sessionId: turn.sessionId,
        reviewer: 'unknown',
        policy: turn.policy,
        decision: 'downstream_timeout',
        elapsedMs: Date.now() - turn.createdAt,
      });
    }
    this.finishPromptTurn(turn, 'failed', {
      code: 'downstream_error',
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof AaiError && error.data !== undefined ? { data: error.data } : {}),
    });
  }

  private notifyPromptTurnWaiters(turn: PromptTurnState): void {
    const waiters = Array.from(turn.waiters);
    turn.waiters.clear();
    for (const waiter of waiters) {
      waiter();
    }
  }

  private getPromptTurn(turnId: string): PromptTurnState {
    const turn = this.promptTurns.get(turnId);
    if (!turn) {
      throw new AaiError(
        'INVALID_PARAMS',
        `No ACP prompt turn found for turn '${turnId}'. Call turn/start first, or use a valid turnId returned by the gateway.`
      );
    }
    return turn;
  }

  private clearPromptTurnsForLocal(appId: string): void {
    for (const [id, pending] of this.pendingRequests) {
      if (pending.appId !== appId) continue;
      clearTimeout(pending.timer);
      this.pendingRequests.delete(id);
      pending.reject(new Error('ACP agent stopped'));
    }
    for (const turn of Array.from(this.promptTurns.values())) {
      if (turn.appId !== appId) {
        continue;
      }

      if (!terminal(turn.status)) {
        this.finishPromptTurn(
          turn,
          'cancelled',
          {
            code: 'downstream_stopped',
            message: `ACP agent '${appId}' stopped before the turn completed.`,
          },
          'cancelled',
          false
        );
      }

      // Keep terminal results readable until normal retention cleanup.
    }

    for (const [sessionId, owner] of Array.from(this.sessionOwners.entries())) {
      if (owner === appId) {
        this.sessionOwners.delete(sessionId);
        this.policies.delete(sessionId);
      }
    }
  }

  private sendRequest(
    appId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    const state = this.states.get(appId);
    if (!state?.proc.stdin) {
      throw new AaiError('SERVICE_UNAVAILABLE', `ACP agent '${appId}' is not running`);
    }

    const id = ++this.requestId;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params,
    });

    logger.debug(
      {
        appId,
        method,
        sessionId: typeof params.sessionId === 'string' ? params.sessionId : undefined,
        timeoutMs: timeoutMs > 0 ? timeoutMs : undefined,
      },
      'ACP request started'
    );

    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pendingRequests.delete(String(id));
              logger.error({ appId, method, timeoutMs }, 'ACP request timed out');
              reject(new AaiError('TIMEOUT', `${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;
      this.pendingRequests.set(String(id), {
        appId,
        resolve: (value) => {
          logger.debug({ appId, method }, 'ACP request completed');
          resolve(value);
        },
        reject: (error) => {
          logger.error(
            {
              appId,
              method,
              error: error?.message ?? error,
              ...(error instanceof AaiError && error.data !== undefined
                ? { errorData: error.data }
                : {}),
            },
            'ACP request failed'
          );
          reject(error);
        },
        timer,
        timeoutMs: timeoutMs > 0 ? timeoutMs : undefined,
        method,
        sessionId: typeof params.sessionId === 'string' ? params.sessionId : undefined,
      });
      state.proc.stdin?.write(`${payload}\n`);
    });
  }

  private handleMessage(appId: string, data: string): void {
    const state = this.states.get(appId);
    if (!state) return;

    const combined = state.buffer + data;
    const lines = combined.split('\n');
    state.buffer = lines.pop() ?? '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const message = JSON.parse(trimmed) as JsonRpcMessage;
        this.dispatchMessage(message, appId);
      } catch (err) {
        logger.warn({ appId, line: trimmed, err }, 'Failed to parse ACP message');
      }
    }
  }

  private dispatchMessage(message: JsonRpcMessage, source?: string): void {
    if (source && 'method' in message) {
      const sessionId = extractSessionId(message.params);
      if (sessionId && this.sessionOwners.get(sessionId) !== source) return;
    }
    if (isJsonRpcRequest(message) && message.method === 'session/request_permission') {
      void this.handlePermissionRequest(message).catch((err) => {
        logger.warn(
          { err, method: message.method, id: message.id },
          'Failed to handle ACP request'
        );
      });
      return;
    }

    if ('id' in message && !('method' in message)) {
      const pending = this.pendingRequests.get(String(message.id));
      if (!pending || (source && pending.appId !== source)) {
        return;
      }

      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      this.pendingRequests.delete(String(message.id));

      if (message.error) {
        // Keep the JSON-RPC code under its own key: adapters signal "unknown session"
        // with -32002 and put free-form details in `data`, which may already have a `code`.
        const downstream =
          message.error.data !== undefined && typeof message.error.data === 'object'
            ? (message.error.data as Record<string, unknown>)
            : {};
        pending.reject(
          new AaiError('INTERNAL_ERROR', message.error.message, {
            ...downstream,
            rpcCode: message.error.code,
          })
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (isJsonRpcNotification(message) && message.method === 'session/update') {
      const sessionId = extractSessionId(message.params);
      if (sessionId) {
        this.capturePromptUpdate(sessionId, message.params);
      }
    }
  }

  private async handlePermissionRequest(message: JsonRpcRequest): Promise<void> {
    const sessionId = extractSessionId(message.params);
    if (!sessionId) {
      return;
    }

    const turn = this.resolvePromptTurnForPermission(sessionId);
    const appId = turn?.appId ?? this.sessionOwners.get(sessionId);
    const pending = createPendingPermissionRequest(message, appId);
    if (!pending) {
      if (appId) {
        await this.sendJsonRpcResult(appId, message.id, {
          outcome: { outcome: 'cancelled' },
        });
      }
      return;
    }

    if (!turn || terminal(turn.status)) {
      await this.sendJsonRpcResult(pending.appId, pending.downstreamRequestId, {
        outcome: { outcome: 'cancelled' },
      });
      return;
    }

    pending.turnId = turn.turnId;
    pending.requestedAt = Date.now();
    this.recordDecision(turn, pending, 'unknown', 'requested', turn.owner);
    this.pendingPermissionRequests.set(pending.permissionId, pending);
    turn.permissionRequests.push(toGatewayPermissionRequest(pending));
    turn.status = 'input_required';
    turn.message = `Waiting for ${turn.permissionRequests.length} permission(s).`;
    turn.lastTouchedAt = Date.now();
    if (turn.inactivityTimer) {
      clearTimeout(turn.inactivityTimer);
      turn.inactivityTimer = undefined;
    }
    this.startPermissionTimer(turn);
    this.publish(turn);
    this.notifyPromptTurnWaiters(turn);
  }

  // codex-acp reports Guardian decisions as tool updates, not permission RPCs.
  // No action, rationale, command or rawInput/rawOutput belongs in audit records.
  private captureGuardian(sessionId: string, params: unknown): boolean {
    const update = (
      params as {
        update?: {
          sessionUpdate?: string;
          toolCallId?: string;
          rawInput?: unknown;
          rawOutput?: unknown;
        };
      }
    )?.update;
    if (
      !update ||
      !['tool_call', 'tool_call_update'].includes(update.sessionUpdate ?? '') ||
      typeof update.toolCallId !== 'string' ||
      !update.toolCallId.startsWith('guardian_assessment:')
    )
      return false;
    const turn = this.resolvePromptTurnForUpdate(sessionId, extractUpdateMessageId(params));
    if (!turn || turn.appId !== 'codex' || terminal(turn.status)) return false;
    const event = (update.rawOutput ?? update.rawInput) as {
      reviewId?: string;
      review?: { status?: string };
      action?: unknown;
    };
    const decision = event?.review?.status;
    if (
      !decision ||
      !['inProgress', 'denied', 'approved', 'aborted', 'timedOut'].includes(decision) ||
      !event.reviewId ||
      update.toolCallId !== 'guardian_assessment:' + event.reviewId
    )
      return false;
    const reviews = (turn.reviews ??= new Map());
    const previous = reviews.get(update.toolCallId);
    if (previous?.closed || (previous && decision === 'inProgress')) return true;
    const now = Date.now();
    const action = JSON.stringify(event.action);
    const current = previous ?? {
      start: now,
      action,
      attempt: 1 + (action ? [...reviews.values()].filter((r) => r.action === action).length : 0),
      closed: false,
    };
    current.closed = decision !== 'inProgress';
    reviews.set(update.toolCallId, current);
    if (decision === 'timedOut') {
      turn.diagnostic = 'downstream_review_timeout_reported';
      turn.reviewTimeouts = (turn.reviewTimeouts ?? 0) + 1;
    }
    audit('approvals', {
      ...turn.owner,
      reviewer: 'auto',
      via: 'guardian',
      taskId: turn.turnId,
      app: turn.appId,
      sessionId,
      permissionId: /^[A-Za-z0-9_-]{1,100}$/.test(event.reviewId) ? event.reviewId : '[redacted]',
      decision,
      attempt: current.attempt,
      durationMs: previous ? now - current.start : undefined,
    });
    this.recordPromptTurnActivity(turn);
    if (decision === 'timedOut') this.publish(turn, 'progress');
    return true;
  }

  private capturePromptUpdate(sessionId: string, params: unknown): void {
    if (this.captureGuardian(sessionId, params)) return;
    const content = extractUpdateContent(params);
    const taskStatus = extractTaskStatus(params);
    if (content.length === 0 && !taskStatus) {
      return;
    }

    logger.debug(
      {
        sessionId,
        contentBlocks: content.length,

        taskStatus: taskStatus?.status,
      },
      'ACP session/update received'
    );

    const updateMessageId = extractUpdateMessageId(params);
    const turn = this.resolvePromptTurnForUpdate(sessionId, updateMessageId);
    if (!turn) {
      return;
    }

    if (terminal(turn.status)) {
      return;
    }

    if (updateMessageId) {
      this.bindMessageIdToTurn(sessionId, updateMessageId, turn);
    }

    let contentChanged = false;
    if (content.length > 0) {
      this.trackReply(turn, params, updateMessageId, content);
      contentChanged = this.appendPromptTurnContent(turn, content) || contentChanged;
    }

    // session/update taskStatus is treated as downstream activity only.
    // It does not map to the lifetime of the gateway prompt turn.
    if (contentChanged || taskStatus) {
      this.recordPromptTurnActivity(turn);
    }

    if (contentChanged) {
      if (Date.now() - (turn.lastProgress ?? 0) >= 1000) {
        turn.lastProgress = Date.now();
        this.publish(turn, 'progress');
      }
      this.notifyPromptTurnWaiters(turn);
    }
  }

  // Track ACP message boundaries independently of the legacy concatenated stream.
  private trackReply(
    turn: PromptTurnState,
    params: unknown,
    id: string | undefined,
    content: AcpContentBlock[]
  ): void {
    const update = (
      params as { update?: { sessionUpdate?: string; _meta?: Record<string, unknown> } }
    ).update;
    if (update?.sessionUpdate !== 'agent_message_chunk') return;
    const phase = update._meta?.phase;
    if (phase === 'commentary') return;
    if (turn.finalPhase && phase !== 'final_answer' && id !== turn.lastReplyId) return;
    if (!id && phase !== 'final_answer') {
      turn.lastReply = undefined;
      turn.lastReplyId = undefined;
      return;
    }
    if (
      !turn.lastReply ||
      turn.lastReplyId !== id ||
      (phase === 'final_answer' && !turn.finalPhase)
    ) {
      turn.lastReply = [];
      turn.lastReplyId = id;
      turn.replyChars = 0;
    }
    if (phase === 'final_answer') turn.finalPhase = true;
    for (const block of content) {
      if (block.type === 'text' && typeof block.text === 'string') {
        // Some adapters resend a complete message after streaming its pieces.
        const previous = turn.lastReply.length === 1 ? turn.lastReply[0].text : undefined;
        const delta =
          typeof previous === 'string' && block.text.startsWith(previous) && previous.length > 1
            ? block.text.slice(previous.length)
            : block.text;
        const text = delta.slice(0, ACP_MAX_OUTPUT_CHARS - (turn.replyChars ?? 0));
        if (text.length < delta.length) turn.truncated = true;
        turn.replyChars = (turn.replyChars ?? 0) + text.length;
        appendAccumulatedContentBlock(turn.lastReply, { ...block, text });
      } else appendAccumulatedContentBlock(turn.lastReply, block);
    }
  }

  private appendPromptTurnContent(turn: PromptTurnState, incoming: AcpContentBlock[]): boolean {
    let changed = false;

    for (const block of incoming) {
      if (block.type === 'text' && typeof block.text === 'string') {
        const merged = mergePromptText(turn.outputText, block.text);
        if (merged.deltaText.length === 0) {
          continue;
        }

        const remaining = ACP_MAX_OUTPUT_CHARS - turn.outputText.length;
        if (merged.deltaText.length > remaining) turn.truncated = true;
        const delta = merged.deltaText.slice(0, remaining);
        if (!delta) continue;
        (turn.deltas ??= []).push({ ...block, text: delta });
        turn.outputText = merged.mergedText;
        appendAccumulatedContentBlock(turn.content, { ...block, text: delta });
        appendAccumulatedContentBlock(turn.pendingContent, { ...block, text: delta });
        changed = true;
        continue;
      }

      const appended = appendAccumulatedContentBlock(turn.content, block);
      if (appended) {
        (turn.deltas ??= []).push({ ...block });
        appendAccumulatedContentBlock(turn.pendingContent, block);
      }
      changed = appended || changed;
    }

    if (!changed) {
      return false;
    }

    turn.lastTouchedAt = Date.now();
    return true;
  }

  private finishPromptTurn(
    turn: PromptTurnState,
    state: 'completed' | 'failed' | 'cancelled',
    error?: GatewayTurnError,
    stopReason?: string | null,
    advanceQueue = true,
    releaseSessionBinding = true
  ): void {
    if (terminal(turn.status)) {
      return;
    }

    turn.reviews?.clear();
    turn.status = state;
    turn.finishedAt = Date.now();
    turn.message = undefined;
    turn.error = error;
    turn.stopReason = stopReason ?? null;
    turn.lastTouchedAt = Date.now();
    turn.finishedAsCancelOrTimeout = state === 'cancelled' || state === 'failed';
    if (turn.inactivityTimer) {
      clearTimeout(turn.inactivityTimer);
      turn.inactivityTimer = undefined;
    }
    if (turn.drainTimer) {
      clearTimeout(turn.drainTimer);
      turn.drainTimer = undefined;
    }
    this.clearPermissionTimer(turn);
    this.clearAllPendingPermissionRequests(turn);

    if (releaseSessionBinding) {
      this.releaseTurnSessionBinding(turn, advanceQueue);
    } else {
      this.dequeuePromptTurn(turn.sessionId, turn.turnId);
    }

    logger.info(
      {
        appId: turn.appId,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        state,
        stopReason: turn.stopReason,
        durationMs: turn.startedAt ? Date.now() - turn.startedAt : undefined,
        outputChars: turn.outputText.length,
        ...(error ? { error: error.message } : {}),
        ...(error?.data !== undefined ? { errorData: error.data } : {}),
      },
      'ACP session/prompt turn finished'
    );
    this.publish(turn);
    this.notifyPromptTurnWaiters(turn);
  }

  private launchNextPromptTurn(sessionId: string): void {
    const queued = this.queuedTurnIdsBySession.get(sessionId);
    if (!queued || queued.length === 0) {
      return;
    }

    const nextTurnId = queued.shift();
    if (!nextTurnId) {
      return;
    }

    if (queued.length === 0) {
      this.queuedTurnIdsBySession.delete(sessionId);
    } else {
      this.queuedTurnIdsBySession.set(sessionId, queued);
    }

    const nextTurn = this.promptTurns.get(nextTurnId);
    if (!nextTurn || terminal(nextTurn.status)) {
      this.launchNextPromptTurn(sessionId);
      return;
    }

    this.launchPromptTurn(nextTurn);
  }

  private dequeuePromptTurn(sessionId: string, turnId: string): void {
    const queued = this.queuedTurnIdsBySession.get(sessionId);
    if (!queued) {
      return;
    }

    const nextQueued = queued.filter((candidate) => candidate !== turnId);
    if (nextQueued.length === 0) {
      this.queuedTurnIdsBySession.delete(sessionId);
      return;
    }

    this.queuedTurnIdsBySession.set(sessionId, nextQueued);
  }

  private removePromptTurn(turnId: string): void {
    const turn = this.promptTurns.get(turnId);
    if (!turn) {
      return;
    }

    if (turn.cleanupTimer) {
      clearTimeout(turn.cleanupTimer);
    }
    if (turn.inactivityTimer) {
      clearTimeout(turn.inactivityTimer);
    }
    if (turn.drainTimer) {
      clearTimeout(turn.drainTimer);
    }
    this.clearPermissionTimer(turn);

    this.clearAllPendingPermissionRequests(turn);

    if (this.activeTurnIdsBySession.get(turn.sessionId) === turn.turnId) {
      this.activeTurnIdsBySession.delete(turn.sessionId);
    } else {
      this.dequeuePromptTurn(turn.sessionId, turn.turnId);
    }

    this.unbindTurnMessageIds(turn);
    this.promptTurns.delete(turnId);
  }

  private takePendingTurnContent(turn: PromptTurnState): AcpContentBlock[] {
    const content = turn.pendingContent.map((block) => ({ ...block }));
    turn.pendingContent = [];
    return content;
  }

  private recordPromptTurnActivity(turn: PromptTurnState): void {
    turn.lastTouchedAt = Date.now();
    turn.lastUpdateAt = turn.lastTouchedAt;

    if (turn.inactivityTimer) {
      clearTimeout(turn.inactivityTimer);
      turn.inactivityTimer = undefined;
    }

    if (turn.status === 'input_required') {
      return;
    }

    turn.inactivityTimer = setTimeout(() => {
      const nextTurn = this.promptTurns.get(turn.turnId);
      if (!nextTurn || terminal(nextTurn.status) || nextTurn.status === 'input_required') {
        return;
      }

      const inactiveForMs = Date.now() - nextTurn.lastUpdateAt;
      logger.warn(
        {
          sessionId: nextTurn.sessionId,
          turnId: nextTurn.turnId,
          inactiveForMs,
          timeoutMs: ACP_TURN_INACTIVITY_TIMEOUT_MS,
        },
        'ACP turn timed out waiting for session/update activity'
      );
      void this.handlePromptTurnInactivityTimeout(nextTurn);
    }, ACP_TURN_INACTIVITY_TIMEOUT_MS);
  }

  private async handlePromptTurnInactivityTimeout(turn: PromptTurnState): Promise<void> {
    if (terminal(turn.status) || turn.status === 'input_required') {
      return;
    }

    const error: GatewayTurnError = {
      code: 'downstream_timeout',
      message: `ACP turn timed out after ${ACP_TURN_INACTIVITY_TIMEOUT_MS}ms without any session/update activity.`,
    };
    turn.awaitingDownstreamResponse = true;

    try {
      await this.sendNotification(turn.appId, 'session/cancel', { sessionId: turn.sessionId });
    } catch (cancelError) {
      logger.warn(
        { appId: turn.appId, sessionId: turn.sessionId, turnId: turn.turnId, err: cancelError },
        'Failed to send ACP session/cancel after inactivity timeout'
      );
    }

    this.finishPromptTurn(turn, 'failed', error, null, false, false);
    this.schedulePromptTurnDrain(turn);
  }

  private schedulePromptTurnDrain(turn: PromptTurnState): void {
    if (turn.drainTimer) {
      clearTimeout(turn.drainTimer);
    }

    turn.drainTimer = setTimeout(() => {
      const nextTurn = this.promptTurns.get(turn.turnId);
      if (!nextTurn?.awaitingDownstreamResponse) {
        return;
      }

      logger.warn(
        {
          sessionId: nextTurn.sessionId,
          turnId: nextTurn.turnId,
          timeoutMs: ACP_SESSION_TIMEOUT_MS,
        },
        'ACP prompt turn drain window expired; releasing session binding locally'
      );
      nextTurn.awaitingDownstreamResponse = false;
      this.releaseTurnSessionBinding(nextTurn, true);
    }, ACP_SESSION_TIMEOUT_MS);
  }

  private handleSettledPromptResponseAfterLocalFinish(turn: PromptTurnState): void {
    if (!turn.awaitingDownstreamResponse) {
      return;
    }

    turn.awaitingDownstreamResponse = false;
    if (turn.drainTimer) {
      clearTimeout(turn.drainTimer);
      turn.drainTimer = undefined;
    }
    this.releaseTurnSessionBinding(turn, true);
  }

  private releaseTurnSessionBinding(turn: PromptTurnState, advanceQueue: boolean): void {
    if (this.activeTurnIdsBySession.get(turn.sessionId) === turn.turnId) {
      this.activeTurnIdsBySession.delete(turn.sessionId);
      if (advanceQueue) {
        // Delay launching the next turn after cancel/timeout to let downstream finish cleanup
        if (turn.finishedAsCancelOrTimeout) {
          this.coolingDown.add(turn.sessionId);
          setTimeout(() => {
            this.coolingDown.delete(turn.sessionId);
            this.launchNextPromptTurn(turn.sessionId);
          }, ACP_TURN_TRANSITION_DELAY_MS).unref();
        } else {
          this.launchNextPromptTurn(turn.sessionId);
        }
      }
      return;
    }

    this.dequeuePromptTurn(turn.sessionId, turn.turnId);
  }

  private resolvePromptTurnForPermission(sessionId: string): PromptTurnState | undefined {
    const activeTurnId = this.activeTurnIdsBySession.get(sessionId);
    if (!activeTurnId) {
      return undefined;
    }

    return this.promptTurns.get(activeTurnId);
  }

  private resolvePromptTurnForUpdate(
    sessionId: string,
    updateMessageId?: string
  ): PromptTurnState | undefined {
    if (updateMessageId) {
      const trackedTurnId = this.trackedTurnIdsBySessionAndMessage.get(
        buildSessionMessageKey(sessionId, updateMessageId)
      );
      if (trackedTurnId) {
        return this.promptTurns.get(trackedTurnId);
      }
    }

    const activeTurnId = this.activeTurnIdsBySession.get(sessionId);
    if (!activeTurnId) {
      return undefined;
    }

    return this.promptTurns.get(activeTurnId);
  }

  private bindMessageIdToTurn(sessionId: string, messageId: string, turn: PromptTurnState): void {
    const key = buildSessionMessageKey(sessionId, messageId);
    this.trackedTurnIdsBySessionAndMessage.set(key, turn.turnId);
    turn.trackedMessageIds.add(messageId);
  }

  private unbindTurnMessageIds(turn: PromptTurnState): void {
    for (const messageId of turn.trackedMessageIds) {
      this.trackedTurnIdsBySessionAndMessage.delete(
        buildSessionMessageKey(turn.sessionId, messageId)
      );
    }
    turn.trackedMessageIds.clear();
  }

  private removePendingPermissionRequest(turn: PromptTurnState, permissionId: string): void {
    this.pendingPermissionRequests.delete(permissionId);
    turn.permissionRequests = turn.permissionRequests.filter(
      (r) => r.permissionId !== permissionId
    );
  }

  private clearAllPendingPermissionRequests(turn: PromptTurnState): void {
    for (const req of turn.permissionRequests ?? []) {
      const pending = this.pendingPermissionRequests.get(req.permissionId);
      if (pending) this.recordDecision(turn, pending, 'unknown', 'withdrawn', turn.owner);
      this.pendingPermissionRequests.delete(req.permissionId);
    }
    turn.permissionRequests = [];
  }

  private recordDecision(
    turn: PromptTurnState,
    pending: PendingPermissionRequest,
    reviewer: string,
    decision: string,
    by?: Actor
  ): void {
    audit('approvals', {
      ...by,
      app: turn.appId,
      taskId: turn.turnId,
      sessionId: turn.sessionId,
      permissionId: pending.permissionId,
      optionKind: pending.options.find((o) => o.id === decision)?.kind,
      policy: turn.policy,
      reviewer,
      decision: /^[a-zA-Z0-9_.:-]{1,80}$/.test(decision) ? decision : '[redacted]',
      durationMs: Date.now() - (pending.requestedAt ?? Date.now()),
    });
  }

  private async cancelAllPendingPermissionRequests(
    turn: PromptTurnState,
    reviewer = 'unknown'
  ): Promise<void> {
    const requests = [...(turn.permissionRequests ?? [])];
    for (const req of requests) {
      const pending = this.pendingPermissionRequests.get(req.permissionId);
      if (pending) {
        this.pendingPermissionRequests.delete(req.permissionId);
        this.recordDecision(
          turn,
          pending,
          reviewer,
          'cancelled',
          reviewer === 'timeout' ? turn.owner : actor.getStore()
        );
        await this.sendJsonRpcResult(pending.appId, pending.downstreamRequestId, {
          outcome: { outcome: 'cancelled' },
        });
      }
    }
    this.clearAllPendingPermissionRequests(turn);
  }

  private startPermissionTimer(turn: PromptTurnState): void {
    // Only start the timer once per waiting_permission phase
    if (turn.permissionTimer) {
      return;
    }

    turn.permissionTimer = setTimeout(() => {
      turn.permissionTimer = undefined;
      const liveTurn = this.promptTurns.get(turn.turnId);
      if (!liveTurn || terminal(liveTurn.status) || liveTurn.status !== 'input_required') {
        return;
      }

      logger.warn(
        {
          sessionId: liveTurn.sessionId,
          turnId: liveTurn.turnId,
          pendingCount: liveTurn.permissionRequests.length,
          timeoutMs: ACP_PERMISSION_TIMEOUT_MS,
        },
        'ACP permission request(s) timed out'
      );

      liveTurn.diagnostic = 'gateway_permission_timeout';
      void this.cancelAllPendingPermissionRequests(liveTurn, 'timeout')
        .catch(() => logger.warn('Permission cancel delivery failed'))
        .then(() => {
          if (!terminal(liveTurn.status)) {
            this.finishPromptTurn(liveTurn, 'failed', {
              code: 'permission_timeout',
              message: `Permission request(s) not resolved within ${ACP_PERMISSION_TIMEOUT_MS}ms.`,
            });
          }
        });
    }, ACP_PERMISSION_TIMEOUT_MS);
  }

  private clearPermissionTimer(turn: PromptTurnState): void {
    if (turn.permissionTimer) {
      clearTimeout(turn.permissionTimer);
      turn.permissionTimer = undefined;
    }
  }

  private async sendNotification(
    appId: string,
    method: string,
    params: Record<string, unknown>
  ): Promise<void> {
    const state = this.states.get(appId);
    if (!state?.proc.stdin) {
      throw new AaiError('SERVICE_UNAVAILABLE', `ACP agent '${appId}' is not running`);
    }

    const payload = JSON.stringify({
      jsonrpc: '2.0',
      method,
      params,
    });

    logger.debug(
      {
        appId,
        method,
        sessionId: typeof params.sessionId === 'string' ? params.sessionId : undefined,
      },
      'ACP notification sent'
    );

    state.proc.stdin.write(`${payload}\n`);
  }

  private async sendJsonRpcResult(
    appId: string,
    id: number | string,
    result: Record<string, unknown>
  ): Promise<void> {
    const state = this.states.get(appId);
    if (!state?.proc.stdin) {
      throw new AaiError('SERVICE_UNAVAILABLE', `ACP agent '${appId}' is not running`);
    }

    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      result,
    });

    logger.debug({ appId, responseTo: id }, 'ACP response sent');
    state.proc.stdin.write(`${payload}\n`);
  }

  scheduleTurnCleanup(intervalMs: number, retentionMs: number): void {
    if (this.turnCleanupInterval) {
      clearInterval(this.turnCleanupInterval);
    }

    this.turnCleanupInterval = setInterval(() => {
      this.cleanupFinishedTurns(retentionMs);
    }, intervalMs);

    logger.debug({ intervalMs, retentionMs }, 'Turn cleanup scheduled');
  }

  unscheduleTurnCleanup(): void {
    if (this.turnCleanupInterval) {
      clearInterval(this.turnCleanupInterval);
      this.turnCleanupInterval = undefined;
      logger.debug('Turn cleanup unscheduled');
    }
  }

  cleanupFinishedTurns(retentionMs: number): number {
    const cutoff = Date.now() - retentionMs;
    let cleaned = 0;

    for (const [turnId, turn] of this.promptTurns) {
      if (terminal(turn.status) && turn.finishedAt && turn.finishedAt < cutoff) {
        this.removePromptTurn(turnId);
        cleaned++;
      }
    }

    for (const [id, t] of this.recovered)
      if (Date.parse(String(t.lastUpdatedAt)) < cutoff) {
        this.recovered.delete(id);
        cleaned++;
      }
    return cleaned;
  }
}

function isJsonRpcNotification(message: JsonRpcMessage): message is JsonRpcNotification {
  return 'method' in message && !('id' in message);
}

function isJsonRpcRequest(message: JsonRpcMessage): message is JsonRpcRequest {
  return 'method' in message && 'id' in message;
}

function extractSessionId(params: unknown): string | null {
  if (!params || typeof params !== 'object') {
    return null;
  }

  const sessionId = (params as { sessionId?: unknown }).sessionId;
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
}

function extractUpdateContent(params: unknown): AcpContentBlock[] {
  if (!params || typeof params !== 'object') {
    return [];
  }

  const update = (params as { update?: unknown }).update;
  if (!update || typeof update !== 'object') {
    return [];
  }

  const sessionUpdate = (update as { sessionUpdate?: unknown }).sessionUpdate;
  if (
    sessionUpdate === 'available_commands_update' ||
    sessionUpdate === 'usage_update' ||
    sessionUpdate === 'session_title_update'
  ) {
    return [];
  }

  const candidates = [
    update,
    (update as { content?: unknown }).content,
    (update as { output?: unknown }).output,
    (update as { delta?: unknown }).delta,
    (update as { response?: unknown }).response,
  ];

  return normalizeContentBlocks(candidates);
}

function extractUpdateMessageId(params: unknown): string | undefined {
  if (!params || typeof params !== 'object') {
    return undefined;
  }

  const update = (params as { update?: unknown }).update;
  if (!update || typeof update !== 'object') {
    return undefined;
  }

  const messageId = (update as { messageId?: unknown }).messageId;
  return typeof messageId === 'string' && messageId.length > 0 ? messageId : undefined;
}

function extractTaskStatus(params: unknown): {
  status: 'queued' | 'working' | 'completed' | 'failed' | 'cancelled';
  message?: string;
} | null {
  if (!params || typeof params !== 'object') {
    return null;
  }

  const candidates = [
    params,
    (params as { update?: unknown }).update,
    (params as { session?: unknown }).session,
  ];

  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') {
      continue;
    }

    const rawStatus =
      (candidate as { status?: unknown }).status ??
      (candidate as { state?: unknown }).state ??
      (candidate as { phase?: unknown }).phase;

    const status = normalizeTaskStatusValue(rawStatus);
    if (!status) {
      continue;
    }

    const message =
      extractStringField(candidate, 'message') ??
      extractStringField(candidate, 'title') ??
      extractStringField(candidate, 'detail');

    return message ? { status, message } : { status };
  }

  return null;
}

function normalizeTaskStatusValue(
  value: unknown
): 'queued' | 'working' | 'completed' | 'failed' | 'cancelled' | null {
  if (typeof value !== 'string') {
    return null;
  }

  switch (value.toLowerCase()) {
    case 'queued':
    case 'pending':
      return 'queued';
    case 'working':
    case 'running':
    case 'in_progress':
    case 'streaming':
      return 'working';
    case 'completed':
    case 'complete':
    case 'done':
    case 'finished':
    case 'end_turn':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'interrupted':
      return 'cancelled';
    default:
      return null;
  }
}

function extractStringField(obj: object, key: 'message' | 'title' | 'detail'): string | undefined {
  const value = (obj as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function normalizeSessionNewArgs(args: Record<string, unknown>): Record<string, unknown> {
  if (typeof args.cwd !== 'string' || args.cwd.length === 0) {
    throw new AaiError(
      'INVALID_PARAMS',
      'ACP session/new requires args.cwd (absolute working directory string)'
    );
  }

  // mcpServers is required by codex-acp but we default to empty array if not provided
  const mcpServers = Array.isArray(args.mcpServers) ? args.mcpServers : [];

  return {
    cwd: args.cwd,
    mcpServers,
  };
}

function normalizePromptArgs(
  args: Record<string, unknown>,
  sessionId: string
): Record<string, unknown> {
  const rawPrompt = args.prompt;
  const prompt = Array.isArray(rawPrompt) && rawPrompt.length > 0 ? rawPrompt : undefined;

  if (!prompt) {
    throw createMissingPromptError();
  }

  return {
    sessionId,
    messageId:
      typeof args.messageId === 'string' && args.messageId.length > 0
        ? args.messageId
        : randomUUID(),
    prompt,
  };
}

function requireMessageId(params: Record<string, unknown>): string {
  const messageId = params.messageId;
  if (typeof messageId === 'string' && messageId.length > 0) {
    return messageId;
  }

  throw new AaiError('INTERNAL_ERROR', 'ACP prompt turn is missing messageId');
}

function buildSessionMessageKey(sessionId: string, messageId: string): string {
  return `${sessionId}::${messageId}`;
}

function assertPromptInput(args: Record<string, unknown>): void {
  const hasPromptBlocks = Array.isArray(args.prompt) && args.prompt.length > 0;
  if (!hasPromptBlocks) {
    throw createMissingPromptError();
  }
}

function createMissingPromptError(): AaiError {
  return new AaiError(
    'INVALID_PARAMS',
    'ACP turn/start requires args.prompt (ACP content blocks array)'
  );
}

function requireSessionId(
  args: Record<string, unknown>,
  errorMessage = 'ACP polling requires args.sessionId'
): string {
  const sessionId = args.sessionId;
  if (typeof sessionId === 'string' && sessionId.length > 0) {
    return sessionId;
  }

  throw new AaiError('INVALID_PARAMS', errorMessage);
}

function requireTurnId(args: Record<string, unknown>): string {
  const turnId = args.turnId;
  if (typeof turnId === 'string' && turnId.length > 0) {
    return turnId;
  }

  throw new AaiError('INVALID_PARAMS', 'ACP turn polling requires args.turnId');
}

function requirePermissionId(args: Record<string, unknown>): string {
  const permissionId = args.permissionId;
  if (typeof permissionId === 'string' && permissionId.length > 0) {
    return permissionId;
  }

  throw new AaiError('INVALID_PARAMS', 'ACP turn/respondPermission requires args.permissionId');
}

function normalizePermissionDecision(
  value: unknown,
  pending: PendingPermissionRequest
): { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string } {
  if (!value || typeof value !== 'object') {
    throw new AaiError(
      'INVALID_PARAMS',
      'ACP turn/respondPermission requires args.decision with { type: "select" | "cancel" }.'
    );
  }

  const decision = value as { type?: unknown; optionId?: unknown };
  if (decision.type === 'cancel') {
    return { outcome: 'cancelled' };
  }

  if (decision.type !== 'select') {
    throw new AaiError(
      'INVALID_PARAMS',
      'ACP turn/respondPermission args.decision.type must be "select" or "cancel".'
    );
  }

  const optionId = decision.optionId;
  if (typeof optionId !== 'string' || optionId.length === 0) {
    throw new AaiError(
      'INVALID_PARAMS',
      'ACP turn/respondPermission requires args.decision.optionId when decision.type is "select".'
    );
  }

  const valid = pending.options.some((option) => option.id === optionId);
  if (!valid) {
    throw new AaiError(
      'INVALID_PARAMS',
      `Permission option '${optionId}' is not valid for permission '${pending.permissionId}'.`
    );
  }

  return { outcome: 'selected', optionId };
}

function mergePromptText(
  current: string,
  incoming: string
): {
  mergedText: string;
  deltaText: string;
} {
  if (!incoming) {
    return { mergedText: current, deltaText: '' };
  }

  if (!current) {
    return { mergedText: truncatePromptText(incoming), deltaText: incoming };
  }

  if (incoming === current || current.endsWith(incoming)) {
    return { mergedText: current, deltaText: '' };
  }

  if (incoming.startsWith(current)) {
    return {
      mergedText: truncatePromptText(incoming),
      deltaText: incoming.slice(current.length),
    };
  }

  return {
    mergedText: truncatePromptText(current + incoming),
    deltaText: incoming,
  };
}

function appendAccumulatedContentBlock(target: AcpContentBlock[], block: AcpContentBlock): boolean {
  const last = target[target.length - 1];

  if (block.type === 'text' && typeof block.text === 'string' && block.text.length === 0) {
    return false;
  }

  if (
    last?.type === 'text' &&
    block.type === 'text' &&
    typeof last.text === 'string' &&
    typeof block.text === 'string'
  ) {
    last.text += block.text;
    return true;
  }

  const lastSerialized = last ? JSON.stringify(last) : null;
  const nextSerialized = JSON.stringify(block);
  if (lastSerialized === nextSerialized) {
    return false;
  }

  target.push({ ...block });
  return true;
}

function truncatePromptText(text: string): string {
  if (text.length <= ACP_MAX_OUTPUT_CHARS) {
    return text;
  }

  return text.slice(0, ACP_MAX_OUTPUT_CHARS);
}

function extractResultContent(result: unknown): AcpContentBlock[] {
  return normalizeContentBlocks([result]);
}

function normalizeContentBlocks(candidates: unknown[]): AcpContentBlock[] {
  const blocks = dedupeContentBlocks(
    candidates.flatMap((candidate) => collectContentBlocks(candidate))
  );
  if (blocks.length > 0) {
    return blocks;
  }

  const fragments = Array.from(
    new Set(candidates.flatMap((candidate) => collectTextFragments(candidate)))
  );
  return fragments.map((text) => ({ type: 'text', text }));
}

function dedupeContentBlocks(blocks: AcpContentBlock[]): AcpContentBlock[] {
  const seen = new Set<string>();
  const deduped: AcpContentBlock[] = [];

  for (const block of blocks) {
    const serialized = JSON.stringify(block);
    if (seen.has(serialized)) {
      continue;
    }
    seen.add(serialized);
    deduped.push(block);
  }

  return deduped;
}

function collectContentBlocks(value: unknown): AcpContentBlock[] {
  if (!value) {
    return [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => collectContentBlocks(item));
  }

  if (typeof value !== 'object') {
    return [];
  }

  const record = value as Record<string, unknown>;

  if (isContentBlock(record)) {
    return [record as AcpContentBlock];
  }

  if (record.type === 'content' && record.content) {
    return collectContentBlocks(record.content);
  }

  const nested = [
    record.content,
    record.contents,
    record.output,
    record.outputs,
    record.delta,
    record.response,
    record.responses,
    record.chunk,
    record.chunks,
    record.item,
    record.items,
    record.result,
    record.results,
  ];

  return nested.flatMap((item) => collectContentBlocks(item));
}

function isContentBlock(value: Record<string, unknown>): boolean {
  if (typeof value.type !== 'string') {
    return false;
  }

  switch (value.type) {
    case 'text':
      return typeof value.text === 'string';
    case 'image':
      return true;
    case 'audio':
      return true;
    case 'resource':
      return true;
    case 'resource_link':
      return true;
    default:
      return false;
  }
}

function createPendingPermissionRequest(
  message: JsonRpcRequest,
  appId?: string
): PendingPermissionRequest | null {
  const sessionId = extractSessionId(message.params);
  if (!sessionId || !appId) {
    return null;
  }

  const params =
    message.params && typeof message.params === 'object'
      ? (message.params as Record<string, unknown>)
      : null;
  const toolCall =
    params?.toolCall && typeof params.toolCall === 'object'
      ? (params.toolCall as Record<string, unknown>)
      : null;
  const options = normalizePermissionOptions(params?.options);
  if (options.length === 0) {
    return null;
  }

  const title =
    extractStringField(toolCall ?? {}, 'title') ??
    extractStringField(params ?? {}, 'title') ??
    'Permission request';
  const description =
    firstNonEmptyText(
      toolCall
        ? collectTextFragments(toolCall.content ?? toolCall.rawInput ?? toolCall.rawOutput)
        : []
    ) ??
    extractStringField(params ?? {}, 'detail') ??
    extractStringField(params ?? {}, 'message');

  return {
    appId,
    turnId: '',
    sessionId,
    downstreamRequestId: message.id,
    permissionId: randomUUID(),
    title,
    ...(description ? { description } : {}),
    options,
  };
}

function normalizePermissionOptions(value: unknown): GatewayPermissionOption[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') {
      return [];
    }

    const option = entry as Record<string, unknown>;
    const id = option.optionId;
    const label = option.name;
    if (
      typeof id !== 'string' ||
      id.length === 0 ||
      typeof label !== 'string' ||
      label.length === 0
    ) {
      return [];
    }

    const kind = String(option.kind);
    return [
      {
        id,
        label,
        ...(['allow_once', 'allow_always', 'reject_once', 'reject_always'].includes(kind)
          ? { kind }
          : {}),
      },
    ];
  });
}

function firstNonEmptyText(texts: string[]): string | undefined {
  return texts.find((text) => text.length > 0);
}

function toGatewayPermissionRequest(pending: PendingPermissionRequest): GatewayPermissionRequest {
  return {
    permissionId: pending.permissionId,
    title: pending.title,
    ...(pending.description ? { description: pending.description } : {}),
    options: pending.options.map((option) => ({ ...option })),
  };
}

function extractStopReason(result: unknown): string | null {
  if (!result || typeof result !== 'object') {
    return null;
  }

  const raw =
    (result as { stopReason?: unknown; stop_reason?: unknown }).stopReason ??
    (result as { stopReason?: unknown; stop_reason?: unknown }).stop_reason;
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

function mapStopReasonToGatewayTurnState(stopReason: string | null): 'completed' | 'cancelled' {
  if (!stopReason) {
    return 'completed';
  }

  return stopReason === 'cancelled' ? 'cancelled' : 'completed';
}

function extractPromptCapabilities(
  initializeResult: Record<string, unknown> | null
): Record<string, unknown> {
  if (!initializeResult) {
    return {};
  }

  const agentCapabilities = initializeResult.agentCapabilities;
  if (!agentCapabilities || typeof agentCapabilities !== 'object') {
    return {};
  }

  const promptCapabilities = (agentCapabilities as Record<string, unknown>).promptCapabilities;
  return promptCapabilities && typeof promptCapabilities === 'object'
    ? (promptCapabilities as Record<string, unknown>)
    : {};
}

function collectTextFragments(value: unknown): string[] {
  if (!value) {
    return [];
  }

  if (typeof value === 'string') {
    return value.length > 0 ? [value] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => collectTextFragments(item));
  }

  if (typeof value !== 'object') {
    return [];
  }

  const record = value as Record<string, unknown>;

  if (record.type === 'text' && typeof record.text === 'string' && record.text.length > 0) {
    return [record.text];
  }

  const direct = [
    record.outputText,
    record.text,
    record.delta,
    record.content,
    record.contents,
    record.output,
    record.outputs,
    record.response,
    record.responses,
    record.chunk,
    record.chunks,
    record.item,
    record.items,
    record.result,
    record.results,
  ];

  return direct.flatMap((item) => collectTextFragments(item));
}

let singleton: AcpExecutor | undefined;

export function getAcpExecutor(): AcpExecutor {
  if (!singleton) {
    singleton = new AcpExecutor();
  }
  return singleton;
}
