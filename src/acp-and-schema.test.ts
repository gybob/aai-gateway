import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { Gateway } from './core/gateway.js';
import { importMcpServer } from './core/importer.js';
import { buildGatewayToolDefinitions, generateGatewayToolGuide } from './core/tool-definitions.js';
import { appId, descriptor } from './discovery/descriptors/codex-agent.js';
import { AaiError } from './errors/errors.js';
import { AcpExecutor } from './executors/acp.js';
import {
  generateAppGuideMarkdown,
  generateGuideToolSummary,
} from './guides/app-guide-generator.js';

describe('ACP guide metadata', () => {
  it('renders ACP app guides with exec instructions and examples but without schemas', async () => {
    const executor = new AcpExecutor();
    const capabilities = await executor.loadAppCapabilities(appId, descriptor.access.config);
    const guide = generateAppGuideMarkdown(appId, descriptor, capabilities);

    expect(guide).toContain(
      'To execute tools in this app, you must call the `aai:exec` tool (another tool in this same MCP server).'
    );
    expect(guide).toContain(
      'The `aai:exec` tool accepts three parameters: `app`, `tool`, and `args`.'
    );
    expect(guide).toContain(`set \`app\` to "${appId}"`);
    expect(guide).not.toContain('No description provided.');
    expect(guide).toContain('### session/new');
    expect(guide).toContain('### session/set_mode');
    expect(guide).toContain('approvalPolicy: auto');
    expect(guide).toContain('waiting_permission');
    expect(guide).toContain('allow_once');
    expect(guide).toContain('### turn/start');
    expect(guide).toContain('### turn/respondPermission');
    expect(guide).toContain('Create a new persistent session');
    expect(guide).toContain('### turn/cancel');
    expect(guide).not.toContain('"inputSchema"');
    expect(guide).not.toContain('## Schema Lookup');
    expect(guide).not.toContain('## Examples');
    expect(guide).not.toContain('args：');
    // Examples are compact single-line JSON, one per tool, with no pretty-printing.
    expect(guide).toMatch(/\{"app":"codex","tool":"session\/new"[^\n]*\}`/);
    expect(guide).toMatch(/\{"app":"codex","tool":"turn\/start"[^\n]*\}`/);
    expect(guide).not.toMatch(/\{\n\s+"app"/);
    expect(guide).not.toContain('Protocol:');
  });

  it('uses concise guide tool summaries focused on app purpose', () => {
    expect(generateGuideToolSummary(appId, descriptor)).toBe(
      `Codex — ${descriptor.exposure.summary} Call this to see available tools and usage.`
    );
  });

  it('renders MCP app guides with execution instructions before schemas', () => {
    const guide = generateAppGuideMarkdown(
      'brave-search',
      {
        app: {
          name: {
            default: 'Brave Search',
          },
        },
        access: {
          protocol: 'mcp',
        },
        exposure: {
          summary: 'Use this MCP for Brave web search.',
        },
      } as any,
      {
        title: 'MCP Tools',
        tools: [
          {
            name: 'search',
            description: 'Run a web search using Brave Search.',
            inputSchema: {
              type: 'object',
              properties: {
                query: {
                  type: 'string',
                },
              },
              required: ['query'],
            },
          },
        ],
      }
    );

    expect(guide).toContain(
      'To execute tools in this app, you must call the `aai:exec` tool (another tool in this same MCP server).'
    );
    expect(guide).toContain(
      'The `aai:exec` tool accepts three parameters: `app`, `tool`, and `args`.'
    );
    expect(guide).toContain('set `app` to "brave-search"');
    expect(guide).toContain('set `tool` to one of the tool names below');
    expect(guide).not.toContain('- App ID:');
    expect(guide).not.toContain('- Summary:');
    expect(guide).not.toContain('## Examples');
    expect(guide).toContain('### search');
    expect(guide).toContain('"inputSchema"');
  });
});

describe('Gateway guide formatting', () => {
  it('renders mcp:import with exec instructions and complete examples', async () => {
    const gateway = new Gateway();
    const result = gateway.handleGatewayToolGuide('mcp:import');
    const guide = result.text;

    expect(guide).toContain('Call `aai:exec` with `tool: "mcp:import"`');
    expect(guide).toContain('Phase 1 — inspect');
    expect(guide).toContain('"tool":"aai:exec"');
    expect(guide).not.toContain('## Schema');
    expect(guide).toContain('| Parameter | Type | Required | Description |');
    expect(guide).toContain('## API keys');
    expect(guide).toContain('${VAR_NAME}');
    expect(guide).toContain('Never ask the user to send API keys or tokens in chat');
    expect(guide).toContain('open that file with `open ');
  });

  it('renders skill:import with the same exec guidance format', async () => {
    const gateway = new Gateway();
    const result = gateway.handleGatewayToolGuide('skill:import');
    const guide = result.text;

    expect(guide).toContain('To perform the actual import, you must call the `aai:exec` tool');
    expect(guide).toContain('## Example');
    expect(guide).not.toContain('## Examples');
    expect(guide).toContain('"tool":"aai:exec"');
    expect(guide).not.toContain('## Schema');
  });
});

describe('App policy and agent overrides', () => {
  function createCaller(id: string) {
    return {
      id,
      name: id,
      transport: 'mcp',
      type: 'codex',
    } as const;
  }

  function createApp(appId: string, source: 'mcp-import' | 'skill-import' = 'mcp-import') {
    return {
      appId,
      source,
      descriptor: {
        schemaVersion: '2.0',
        version: '1.0.0',
        app: {
          name: {
            default: appId,
          },
        },
        access: {
          protocol: 'mcp',
        },
        exposure: {
          summary: `Summary for ${appId}`,
        },
      },
    } as any;
  }

  it('lists importer-only apps for every agent and allows other agents to enable them', async () => {
    const previousHome = process.env.AAI_HOME;
    process.env.AAI_HOME = join(tmpdir(), `aai-gateway-policy-${Date.now()}`);

    try {
      const gateway = new Gateway();
      (gateway as any).appRegistry.set('brave-search', createApp('brave-search'));

      const importer = createCaller('agent-importer');
      const otherAgent = createCaller('agent-other');

      const { saveAppPolicyState } = await import('./storage/agent-state.js');
      await saveAppPolicyState('brave-search', {
        defaultEnabled: 'importer-only',
        importerAgentId: importer.id,
        updatedAt: new Date().toISOString(),
      });

      const importerTools = await gateway.listTools(importer);
      expect(importerTools.map((tool) => tool.name)).toContain('app:brave-search');

      const otherToolsBefore = await gateway.listTools(otherAgent);
      expect(otherToolsBefore.map((tool) => tool.name)).not.toContain('app:brave-search');

      const otherListBefore = await gateway.handleListAllApps(otherAgent);
      expect(otherListBefore.structuredContent).toEqual({
        apps: [
          expect.objectContaining({
            app: 'brave-search',
            enabled: false,
            removable: true,
          }),
        ],
      });

      await gateway.handleEnableApp({ app: 'brave-search' }, otherAgent);

      const otherToolsAfter = await gateway.listTools(otherAgent);
      expect(otherToolsAfter.map((tool) => tool.name)).toContain('app:brave-search');

      const otherListAfter = await gateway.handleListAllApps(otherAgent);
      expect(otherListAfter.structuredContent).toEqual({
        apps: [
          expect.objectContaining({
            app: 'brave-search',
            enabled: true,
            removable: true,
          }),
        ],
      });
    } finally {
      if (previousHome === undefined) {
        delete process.env.AAI_HOME;
      } else {
        process.env.AAI_HOME = previousHome;
      }
    }
  });
});

describe('Codex session approvals', () => {
  type Result = ReturnType<AcpExecutor['execute']>;
  function setup(): {
    executor: AcpExecutor;
    send: ReturnType<typeof vi.fn>;
    run: (tool: string, args: Record<string, unknown>, app?: string) => Result;
  } {
    const executor = new AcpExecutor();
    const send = vi.fn().mockResolvedValueOnce({ sessionId: 's' }).mockResolvedValue({});
    Object.assign(executor, { ensureInitialized: vi.fn(), sendRequest: send });
    const run = (tool: string, args: Record<string, unknown>, app = 'codex'): Result =>
      executor.execute(app, descriptor.access.config, tool, args);
    return { executor, send, run };
  }

  it.each([
    ['auto', 'agent'],
    ['parent', 'workspace-write'],
  ])('applies %s before returning the session', async (approvalPolicy, modeId) => {
    const { send, run } = setup();
    expect(await run('session/new', { cwd: '/tmp', approvalPolicy })).toMatchObject({
      success: true,
      data: { sessionId: 's' },
    });
    expect(send.mock.calls).toEqual([
      ['codex', 'session/new', { cwd: '/tmp', mcpServers: [] }, expect.any(Number)],
      ['codex', 'session/set_mode', { sessionId: 's', modeId }, expect.any(Number)],
    ]);
  });

  it('keeps adapter defaults and rejects unsupported policies before creating a session', async () => {
    const { executor, send, run } = setup();
    for (const app of ['opencode', 'claude']) {
      const caps = await executor.loadAppCapabilities(app, descriptor.access.config);
      expect(JSON.stringify(caps)).not.toMatch(/approvalPolicy|session\/set_mode/);
      expect(
        (await run('session/new', { cwd: '/tmp', approvalPolicy: 'parent' }, app)).success
      ).toBe(false);
    }
    expect((await run('session/new', { cwd: '/tmp', approvalPolicy: 'never' })).success).toBe(
      false
    );
    expect((await run('session/new', { cwd: '/tmp' })).success).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not silently fall back when the adapter rejects parent review', async () => {
    const { send, run } = setup();
    send.mockRejectedValueOnce(new Error('mode unavailable'));
    expect(await run('session/new', { cwd: '/tmp', approvalPolicy: 'parent' })).toMatchObject({
      success: false,
      error: 'mode unavailable',
    });
  });

  it('restores parent mode before acceptance and keeps failed opens retryable', async () => {
    const { executor, send, run } = setup();
    executor.sessions.save({
      app: 'codex',
      sessionId: 's',
      cwd: '/tmp',
      modeId: 'workspace-write',
      approvalPolicy: 'parent',
      createdAt: 'then',
      lastUsedAt: 'then',
      recovery: 'resume',
    });
    Object.assign(executor, {
      ensureInitialized: vi
        .fn()
        .mockResolvedValue({ agentCapabilities: { sessionCapabilities: { resume: {} } } }),
    });
    send
      .mockReset()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(Error('mode refused'))
      .mockResolvedValue({});
    expect(
      await run('turn/start', { sessionId: 's', prompt: [{ type: 'text', text: 'never' }] })
    ).toMatchObject({ success: false, code: 'session_restore_failed' });
    expect(executor.counts().tasks).toBe(0);
    expect(await run('session/status', { sessionId: 's' })).toMatchObject({
      data: { status: 'recoverable' },
    });
    expect(await run('session/resume', { sessionId: 's' })).toMatchObject({
      success: true,
      data: { status: 'online', approvalPolicy: 'parent' },
    });
    expect(send.mock.calls.map((c) => c[1])).toEqual([
      'session/resume',
      'session/set_mode',
      'session/resume',
      'session/set_mode',
    ]);
    expect(send.mock.calls[3][2]).toEqual({ sessionId: 's', modeId: 'workspace-write' });
  });
  it('keeps missing histories distinct from temporary failures without running a prompt', async () => {
    const { executor, send, run } = setup();
    executor.sessions.save({
      app: 'codex',
      sessionId: 's',
      cwd: '/tmp',
      createdAt: 'then',
      lastUsedAt: 'then',
      recovery: 'resume',
    });
    Object.assign(executor, {
      ensureInitialized: vi
        .fn()
        .mockResolvedValue({ agentCapabilities: { sessionCapabilities: { resume: {} } } }),
    });
    send
      .mockReset()
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new AaiError('NOT_FOUND', 'gone', { code: 'session_not_found' }));
    for (const code of ['session_restore_failed', 'session_not_found', 'session_not_found']) {
      expect(
        await run('turn/start', { sessionId: 's', prompt: [{ type: 'text', text: 'never' }] })
      ).toMatchObject({ success: false, code });
    }
    expect(send).toHaveBeenCalledTimes(2);
    expect(executor.counts().tasks).toBe(0);
    expect(await run('session/status', { sessionId: 's' })).toMatchObject({
      data: { status: 'missing' },
    });
  });
  it('does not persist custom server secrets or restore with a different server list', async () => {
    const { executor, run } = setup();
    await run('session/new', { cwd: '/tmp', mcpServers: [{ token: 'custom-secret' }] });
    expect(JSON.stringify(executor.sessions.list('codex'))).not.toContain('custom-secret');
    expect(executor.sessions.get('s')?.recovery).toBe('external_config');
  });

  it('rejects a stale Codex session before adapter startup, mode changes or task creation', async () => {
    const { run, send, executor } = setup();
    const emit = vi.fn();
    executor.events.subscribe(emit);
    for (const background of [true, false]) {
      const result = await run('turn/start', {
        sessionId: 'previous-worker',
        approvalPolicy: 'parent',
        prompt: [{ type: 'text', text: 'hello' }],
        background,
      });
      expect(result).toMatchObject({
        success: false,
        code: 'session_not_found',
        error: expect.stringContaining('session/new'),
      });
    }
    expect(executor['ensureInitialized']).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(executor.counts().tasks).toBe(0);
  });

  it('only switches idle sessions and blocks prompts until the mode is acknowledged', async () => {
    const { send, run, executor } = setup();
    const change = (): Result => run('session/set_mode', { sessionId: 's', modeId: 'agent' });
    expect((await change()).success).toBe(false);
    await run('session/new', { cwd: '/tmp' });
    expect(
      (await run('session/set_mode', { sessionId: 's', modeId: 'agent-full-access' })).success
    ).toBe(false);
    const active = executor['activeTurnIdsBySession'];
    active.set('s', 'turn');
    expect((await change()).success).toBe(false);
    active.clear();
    let finish!: () => void;
    send.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      })
    );
    const pending = change();
    await Promise.resolve();
    expect((await change()).success).toBe(false);
    expect(
      (await run('turn/start', { sessionId: 's', prompt: [{ type: 'text', text: 'hello' }] })).error
    ).toContain('mode change');
    finish();
    expect((await pending).success).toBe(true);
    expect((await change()).success).toBe(true);
  });

  it('lists and continues sessions the adapter stores itself', async () => {
    const { executor, run } = setup();
    // The adapter is already initialized and reports the conversations it owns.
    executor['states'].set('codex', { initialized: true } as never);
    executor['ensureInitialized'] = vi.fn().mockResolvedValue({
      agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } },
    });
    const send = vi.fn(async (_app: string, method: string) =>
      method === 'session/list'
        ? { sessions: [{ sessionId: 'ext-1', cwd: '/work/project', title: 'Fix bug' }] }
        : {}
    );
    Object.assign(executor, { sendRequest: send });

    const listed = await run('session/list', {});
    expect(listed).toMatchObject({
      success: true,
      data: {
        sessions: expect.arrayContaining([
          expect.objectContaining({
            sessionId: 'ext-1',
            cwd: '/work/project',
            title: 'Fix bug',
            status: 'external',
          }),
        ]),
      },
    });

    expect(
      await run('turn/start', { sessionId: 'ext-1', prompt: [{ type: 'text', text: 'hi' }] })
    ).toMatchObject({ success: true });
    expect(send.mock.calls.map((c) => c[1])).toEqual([
      'session/list',
      'session/list',
      'session/resume',
      'session/prompt',
    ]);
    expect(send.mock.calls[2][2]).toMatchObject({ sessionId: 'ext-1', cwd: '/work/project' });
    expect(executor.sessions.get('ext-1')).toMatchObject({
      app: 'codex',
      cwd: '/work/project',
      recovery: 'resume',
    });
  });

  it('does not start an adapter for an unregistered sessionId', async () => {
    const { executor, send, run } = setup();
    const result = await run('turn/start', {
      sessionId: 'unknown',
      prompt: [{ type: 'text', text: 'hi' }],
    });
    expect(result).toMatchObject({ success: false, code: 'session_not_found' });
    expect(executor['ensureInitialized']).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('follows every page of the adapter session list', async () => {
    const { executor, run } = setup();
    executor['states'].set('codex', { initialized: true } as never);
    executor['ensureInitialized'] = vi.fn().mockResolvedValue({
      agentCapabilities: { sessionCapabilities: { list: {} } },
    });
    const send = vi.fn(async (_app: string, method: string, params?: { cursor?: string }) => {
      if (method !== 'session/list') return {};
      return params?.cursor
        ? { sessions: [{ sessionId: 'ext-2', cwd: '/b' }] }
        : { sessions: [{ sessionId: 'ext-1', cwd: '/a' }], nextCursor: 'page-2' };
    });
    Object.assign(executor, { sendRequest: send });

    const listed = await run('session/list', {});
    const ids = listed.data.sessions.map((s: { sessionId: string }) => s.sessionId);
    expect(ids).toEqual(['ext-1', 'ext-2']);
    expect(send.mock.calls.map((c) => c[2])).toEqual([{}, { cursor: 'page-2' }]);
  });

  it('refuses an external id the adapter does not list, even with a cwd', async () => {
    const { executor, run } = setup();
    executor['states'].set('codex', { initialized: true } as never);
    executor['ensureInitialized'] = vi.fn().mockResolvedValue({
      agentCapabilities: { sessionCapabilities: { list: {} } },
    });
    const send = vi.fn().mockResolvedValue({ sessions: [] });
    Object.assign(executor, { sendRequest: send });

    const result = await run('turn/start', {
      sessionId: 'ext-x',
      cwd: '/work/project',
      prompt: [{ type: 'text', text: 'hi' }],
    });
    expect(result).toMatchObject({ success: false, code: 'session_not_found' });
    expect(send.mock.calls.map((c) => c[1])).toEqual(['session/list']);
    expect(executor.sessions.get('ext-x')).toBeUndefined();
  });

  it('does not let app A claim a session id that app B registered meanwhile', async () => {
    const { executor, run } = setup();
    executor['states'].set('codex', { initialized: true } as never);
    executor['ensureInitialized'] = vi.fn().mockResolvedValue({
      agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } },
    });
    const send = vi.fn(async (_app: string, method: string) => {
      if (method !== 'session/list') return {};
      // App B registers the same ID while app A is waiting for the adapter.
      executor.sessions.save({
        app: 'claude',
        sessionId: 'ext-1',
        cwd: '/b',
        createdAt: new Date().toISOString(),
        recovery: 'resume',
      });
      return { sessions: [{ sessionId: 'ext-1', cwd: '/a' }] };
    });
    Object.assign(executor, { sendRequest: send });

    const result = await run('turn/start', {
      sessionId: 'ext-1',
      prompt: [{ type: 'text', text: 'hi' }],
    });
    expect(result).toMatchObject({ success: false, code: 'session_not_found' });
    expect(send.mock.calls.map((c) => c[1])).toEqual(['session/list']);
    expect(executor.sessions.get('ext-1')).toMatchObject({ app: 'claude' });
  });

  it('treats an adapter -32002 on resume as a missing session', async () => {
    const { executor, run } = setup();
    executor['states'].set('codex', { initialized: true } as never);
    executor['ensureInitialized'] = vi.fn().mockResolvedValue({
      agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } },
    });
    const send = vi.fn(async (_app: string, method: string) => {
      if (method === 'session/list') return { sessions: [{ sessionId: 'ext-1', cwd: '/a' }] };
      // Shape produced by dispatchMessage for a JSON-RPC error envelope.
      throw new AaiError('INTERNAL_ERROR', 'Session not found: ext-1', {
        rpcCode: -32002,
        detail: 'no such session',
      });
    });
    Object.assign(executor, { sendRequest: send });

    const result = await run('turn/start', {
      sessionId: 'ext-1',
      prompt: [{ type: 'text', text: 'hi' }],
    });
    expect(result).toMatchObject({ success: false, code: 'session_not_found' });
    expect(executor.sessions.get('ext-1')).toBeUndefined();
  });
});

describe('ACP executor validation', () => {
  it('returns a clear schema reference when session/new params are invalid', async () => {
    const executor = new AcpExecutor();
    const result = await executor.execute(appId, descriptor.access.config, 'session/new', {});

    expect(result.success).toBe(false);
    expect(result.error).toContain("参数校验失败 for 'session/new'");
    expect(result.error).toContain("缺少必需参数 'cwd'");
    expect(result.schema).toEqual({
      name: 'session/new',
      inputSchema: {
        type: 'object',
        required: ['cwd'],
        properties: {
          approvalPolicy: {
            type: 'string',
            enum: ['auto', 'parent'],
            description: expect.any(String),
          },
          cwd: {
            type: 'string',
            description: 'Absolute working directory for the session.',
          },
        },
      },
    });
  });
});

describe('ACP prompt polling aggregation', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function createTurn(overrides: Record<string, unknown> = {}) {
    return {
      appId,
      turnId: 'turn',
      sessionId: 'session',
      promptMessageId: 'msg-user',
      trackedMessageIds: new Set<string>(['msg-user']),
      outputText: '',
      content: [],
      pendingContent: [],
      status: 'working',
      permissionRequests: [],
      waiters: new Set(),
      lastTouchedAt: Date.now(),
      lastUpdateAt: Date.now(),
      params: { messageId: 'msg-user' },
      ...overrides,
    } as any;
  }

  it('returns unread incremental content instead of repeating prior fragments', () => {
    const executor = new AcpExecutor() as any;
    const turn = {
      appId,
      turnId: 'turn-1',
      sessionId: 'session-1',
      outputText: '',
      content: [],
      pendingContent: [],
      status: 'working',
      waiters: new Set(),
      lastTouchedAt: Date.now(),
      lastUpdateAt: Date.now(),
      params: {},
    } as any;

    executor.appendPromptTurnContent(turn, [{ type: 'text', text: '1' }]);
    expect(executor.buildPromptTurnResult(turn)).toMatchObject({
      turnId: 'turn-1',
      sessionId: 'session-1',
      done: false,
      state: 'running',
      content: [{ type: 'text', text: '1' }],
    });

    executor.appendPromptTurnContent(turn, [{ type: 'text', text: '1+' }]);
    expect(executor.buildPromptTurnResult(turn)).toMatchObject({
      turnId: 'turn-1',
      sessionId: 'session-1',
      done: false,
      state: 'running',
      content: [{ type: 'text', text: '+' }],
    });

    executor.appendPromptTurnContent(turn, [{ type: 'text', text: '1+1 等于 2。' }]);
    expect(executor.buildPromptTurnResult(turn)).toMatchObject({
      turnId: 'turn-1',
      sessionId: 'session-1',
      done: false,
      state: 'running',
      content: [{ type: 'text', text: '1 等于 2。' }],
    });
  });

  it('returns empty content when there is no unread delta', () => {
    const executor = new AcpExecutor() as any;
    const turn = {
      appId,
      turnId: 'turn-2',
      sessionId: 'session-2',
      outputText: '',
      content: [],
      pendingContent: [],
      status: 'working',
      waiters: new Set(),
      lastTouchedAt: Date.now(),
      lastUpdateAt: Date.now(),
      params: {},
    } as any;

    expect(executor.buildPromptTurnResult(turn)).toMatchObject({
      turnId: 'turn-2',
      sessionId: 'session-2',
      done: false,
      state: 'running',
      content: [],
    });
  });

  it('deduplicates repeated content blocks from a single session/update payload', () => {
    const executor = new AcpExecutor() as any;
    const turn = createTurn({ turnId: 'turn-3', sessionId: 'session-3' });

    executor.promptTurns.set(turn.turnId, turn);
    executor.activeTurnIdsBySession.set(turn.sessionId, turn.turnId);

    executor.capturePromptUpdate(turn.sessionId, {
      sessionId: turn.sessionId,
      update: {
        content: [{ type: 'text', text: '和' }],
        delta: [{ type: 'text', text: '和' }],
      },
    });

    expect(executor.buildPromptTurnResult(turn)).toMatchObject({
      turnId: 'turn-3',
      sessionId: 'session-3',
      done: false,
      state: 'running',
      content: [{ type: 'text', text: '和' }],
    });
  });

  it('does not mark a turn done when session/update reports a terminal status', () => {
    const executor = new AcpExecutor() as any;
    const turn = createTurn({ turnId: 'turn-4', sessionId: 'session-4' });

    executor.promptTurns.set(turn.turnId, turn);
    executor.activeTurnIdsBySession.set(turn.sessionId, turn.turnId);

    executor.capturePromptUpdate(turn.sessionId, {
      sessionId: turn.sessionId,
      update: {
        status: 'done',
        message: 'Completed downstream.',
      },
    });

    expect(executor.buildPromptTurnResult(turn)).toMatchObject({
      turnId: 'turn-4',
      sessionId: 'session-4',
      done: false,
      state: 'running',
      content: [],
    });
  });

  it('selects a phased answer and ignores repeated snapshots and later commentary', () => {
    const executor = new AcpExecutor();
    const turn = createTurn({ turnId: 'phase', sessionId: 'session' });
    executor['promptTurns'].set(turn.turnId, turn);
    executor['activeTurnIdsBySession'].set(turn.sessionId, turn.turnId);
    for (const [phase, text] of [
      ['commentary', 'working'],
      ['final_answer', 'Final '],
      ['final_answer', 'answer'],
      ['final_answer', 'Final answer'],
      ['commentary', 'done'],
    ]) {
      executor['capturePromptUpdate'](turn.sessionId, {
        sessionId: turn.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          _meta: { phase },
          content: { type: 'text', text },
        },
      });
    }
    turn.status = 'completed';
    expect(executor.snapshot(turn.turnId, true, 'final')?.content).toEqual([
      { type: 'text', text: 'Final answer' },
    ]);
  });

  it('ignores downstream failed then working status flips for turn completion', () => {
    const executor = new AcpExecutor() as any;
    const turn = createTurn({
      turnId: 'turn-status-flip',
      sessionId: 'session-status-flip',
    });

    executor.promptTurns.set(turn.turnId, turn);
    executor.activeTurnIdsBySession.set(turn.sessionId, turn.turnId);

    executor.capturePromptUpdate(turn.sessionId, {
      sessionId: turn.sessionId,
      update: { status: 'failed', message: 'tool failed' },
    });
    executor.capturePromptUpdate(turn.sessionId, {
      sessionId: turn.sessionId,
      update: { status: 'working', message: 'tool retried' },
    });
    executor.capturePromptUpdate(turn.sessionId, {
      sessionId: turn.sessionId,
      update: {
        content: [{ type: 'text', text: 'still streaming' }],
      },
    });

    expect(executor.buildPromptTurnResult(turn)).toMatchObject({
      turnId: 'turn-status-flip',
      sessionId: 'session-status-flip',
      done: false,
      state: 'running',
      content: [{ type: 'text', text: 'still streaming' }],
    });
  });

  it('completes a turn when session/prompt returns without final content', () => {
    const executor = new AcpExecutor() as any;
    const turn = createTurn({
      turnId: 'turn-ack',
      sessionId: 'session-ack',
      message: 'Turn started.',
    });

    executor.promptTurns.set(turn.turnId, turn);
    executor.activeTurnIdsBySession.set(turn.sessionId, turn.turnId);

    executor.completePromptTurn(turn.turnId, {});

    expect(executor.buildPromptTurnResult(turn)).toMatchObject({
      turnId: 'turn-ack',
      sessionId: 'session-ack',
      done: true,
      state: 'completed',
      stopReason: null,
      content: [],
    });
  });

  it('keeps the downstream JSON-RPC error data when session/prompt fails', () => {
    const executor = new AcpExecutor() as any;
    const turn = createTurn({ turnId: 'turn-err', sessionId: 'session-err' });

    executor.promptTurns.set(turn.turnId, turn);
    executor.activeTurnIdsBySession.set(turn.sessionId, turn.turnId);

    const rejected = new Promise((_resolve, reject) => {
      executor.pendingRequests.set('42', { resolve: () => undefined, reject });
    });
    rejected.catch((error) => executor.failPromptTurn(turn.turnId, error));

    const downstreamData = {
      message: "The 'some-model' model is not supported when using Codex with a ChatGPT account.",
      codex_error_info: 'other',
    };
    executor.dispatchMessage({
      jsonrpc: '2.0',
      id: 42,
      error: { code: -32603, message: 'Internal error', data: downstreamData },
    });

    return rejected.catch(() => {
      expect(executor.buildPromptTurnResult(turn)).toMatchObject({
        state: 'failed',
        error: { code: 'downstream_error', message: 'Internal error', data: downstreamData },
      });
    });
  });

  it('completes a turn when session/prompt returns final content directly', () => {
    const executor = new AcpExecutor() as any;
    const turn = createTurn({
      turnId: 'turn-final',
      sessionId: 'session-final',
      message: 'Turn started.',
    });

    executor.promptTurns.set(turn.turnId, turn);
    executor.activeTurnIdsBySession.set(turn.sessionId, turn.turnId);

    executor.completePromptTurn(turn.turnId, {
      stopReason: 'end_turn',
      content: [{ type: 'text', text: 'ACP_OK' }],
    });

    expect(executor.buildPromptTurnResult(turn)).toMatchObject({
      turnId: 'turn-final',
      sessionId: 'session-final',
      done: true,
      state: 'completed',
      stopReason: 'end_turn',
      content: [{ type: 'text', text: 'ACP_OK' }],
    });
  });

  it('surfaces downstream permission requests through waiting_permission', async () => {
    const executor = new AcpExecutor() as any;
    const turn = createTurn({
      turnId: 'turn-perm',
      sessionId: 'session-perm',
      appId,
    });

    executor.promptTurns.set(turn.turnId, turn);
    executor.activeTurnIdsBySession.set(turn.sessionId, turn.turnId);
    executor.sessionOwners.set(turn.sessionId, appId);

    await executor.handlePermissionRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'session/request_permission',
      params: {
        sessionId: turn.sessionId,
        toolCall: {
          title: 'Delete file',
          content: [{ type: 'text', text: 'Delete /repo/tmp.txt' }],
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once' },
          { optionId: 'reject_once', name: 'Reject' },
        ],
      },
    });

    const result = executor.buildPromptTurnResult(turn);
    expect(result).toMatchObject({
      turnId: 'turn-perm',
      sessionId: 'session-perm',
      done: false,
      state: 'waiting_permission',
      message: 'Waiting for 1 permission(s).',
      content: [],
      permissionRequests: [
        {
          title: 'Delete file',
          description: 'Delete /repo/tmp.txt',
          options: [
            { id: 'allow_once', label: 'Allow once' },
            { id: 'reject_once', label: 'Reject' },
          ],
        },
      ],
    });
    expect((result.permissionRequests as { permissionId: string }[])[0].permissionId).toBeTruthy();
  });

  it('forwards turn/respondPermission to the downstream request and resumes the turn', async () => {
    const executor = new AcpExecutor() as any;
    executor.sendJsonRpcResult = vi.fn().mockResolvedValue(undefined);
    const turn = createTurn({
      turnId: 'turn-respond',
      sessionId: 'session-respond',
      appId,
    });
    const permissionId = 'perm-1';

    turn.status = 'input_required';
    turn.permissionRequests = [
      {
        permissionId,
        title: 'Delete file',
        options: [{ id: 'allow_once', label: 'Allow once' }],
      },
    ];

    executor.promptTurns.set(turn.turnId, turn);
    executor.pendingPermissionRequests.set(permissionId, {
      appId,
      turnId: turn.turnId,
      sessionId: turn.sessionId,
      downstreamRequestId: 9,
      permissionId,
      title: 'Delete file',
      options: [{ id: 'allow_once', label: 'Allow once' }],
    });

    const result = await executor.handleTurnRespondPermissionRequest(appId, {
      turnId: turn.turnId,
      permissionId,
      decision: {
        type: 'select',
        optionId: 'allow_once',
      },
    });

    expect(result).toEqual({
      turnId: turn.turnId,
      accepted: true,
    });
    expect(executor.sendJsonRpcResult).toHaveBeenCalledWith(appId, 9, {
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    });
    expect(turn.status).toBe('working');
    expect(turn.permissionRequests).toEqual([]);
  });

  it('fails a turn after prolonged downstream inactivity', async () => {
    vi.useFakeTimers();

    const executor = new AcpExecutor() as any;
    executor.sendNotification = vi.fn().mockResolvedValue(undefined);
    const now = Date.now();
    const turn = createTurn({
      turnId: 'turn-5',
      sessionId: 'session-5',
      lastTouchedAt: now,
      lastUpdateAt: now,
    });

    executor.promptTurns.set(turn.turnId, turn);
    executor.activeTurnIdsBySession.set(turn.sessionId, turn.turnId);
    executor.recordPromptTurnActivity(turn);

    vi.advanceTimersByTime(10 * 60_000);
    await Promise.resolve();

    expect(executor.buildPromptTurnResult(turn)).toMatchObject({
      turnId: 'turn-5',
      sessionId: 'session-5',
      done: true,
      state: 'failed',
      stopReason: null,
      error: {
        code: 'downstream_timeout',
        message: 'ACP turn timed out after 600000ms without any session/update activity.',
      },
      content: [],
    });
    expect(executor.sendNotification).toHaveBeenCalledWith(appId, 'session/cancel', {
      sessionId: 'session-5',
    });
  });

  it('keeps late updates isolated from the next queued turn after local inactivity failure', async () => {
    vi.useFakeTimers();

    const executor = new AcpExecutor() as any;
    executor.sendNotification = vi.fn().mockResolvedValue(undefined);
    executor.launchPromptTurn = vi.fn((turn: any) => {
      turn.status = 'working';
      turn.message = 'Turn started.';
      executor.activeTurnIdsBySession.set(turn.sessionId, turn.turnId);
    });

    const activeTurn = createTurn({
      turnId: 'turn-active',
      sessionId: 'session-shared',
      promptMessageId: 'msg-active',
      trackedMessageIds: new Set<string>(['msg-active']),
      params: { messageId: 'msg-active' },
    });
    const queuedTurn = createTurn({
      turnId: 'turn-next',
      sessionId: 'session-shared',
      promptMessageId: 'msg-next',
      trackedMessageIds: new Set<string>(['msg-next']),
      params: { messageId: 'msg-next' },
      state: 'running',
      message: 'Waiting to start.',
    });

    executor.promptTurns.set(activeTurn.turnId, activeTurn);
    executor.promptTurns.set(queuedTurn.turnId, queuedTurn);
    executor.activeTurnIdsBySession.set(activeTurn.sessionId, activeTurn.turnId);
    executor.queuedTurnIdsBySession.set(activeTurn.sessionId, [queuedTurn.turnId]);
    executor.recordPromptTurnActivity(activeTurn);

    vi.advanceTimersByTime(10 * 60_000);
    await Promise.resolve();

    expect(activeTurn.status).toBe('failed');
    expect(executor.activeTurnIdsBySession.get(activeTurn.sessionId)).toBe(activeTurn.turnId);
    expect(queuedTurn.status).toBe('working');

    executor.capturePromptUpdate(activeTurn.sessionId, {
      sessionId: activeTurn.sessionId,
      update: {
        messageId: 'msg-old-agent',
        content: [{ type: 'text', text: 'late old update' }],
      },
    });

    expect(executor.buildPromptTurnResult(queuedTurn)).toMatchObject({
      turnId: 'turn-next',
      sessionId: 'session-shared',
      done: false,
      state: 'running',
      message: 'Waiting to start.',
      content: [],
    });

    executor.completePromptTurn(activeTurn.turnId, { stopReason: 'cancelled' });

    // After cancel/timeout, there's a 2s cooldown delay before launching the next turn
    vi.advanceTimersByTime(2_000);

    expect(executor.activeTurnIdsBySession.get(activeTurn.sessionId)).toBe(queuedTurn.turnId);
    expect(queuedTurn.status).toBe('working');
  });
});

describe('Gateway progressive disclosure schemas', () => {
  it('uses lightweight tools/list schemas for large gateway tools', () => {
    const tools = buildGatewayToolDefinitions();

    for (const name of ['mcp:import', 'skill:import']) {
      const tool = tools.find((entry) => entry.name === name);

      expect(tool).toBeDefined();
      expect(tool?.listInputSchema).toBeDefined();
      expect(tool?.listInputSchema).not.toEqual(tool?.inputSchema);
      expect(tool?.listInputSchema).toMatchObject({
        type: 'object',
        properties: {},
        additionalProperties: false,
      });
    }

    // search:discover has no args — inputSchema and listInputSchema are identical
    const searchTool = tools.find((entry) => entry.name === 'search:discover');
    expect(searchTool).toBeDefined();
    expect(searchTool?.listInputSchema).toBeDefined();

    // Low-frequency admin tools also keep their full schema out of tools/list...
    for (const name of ['getAppConfig', 'updateAppConfig']) {
      const tool = tools.find((entry) => entry.name === name);
      expect(tool?.listInputSchema).toMatchObject({
        type: 'object',
        properties: {},
        additionalProperties: false,
      });
    }
  });

  it('documents every parameter in the guide of guide-only admin tools', () => {
    const tools = buildGatewayToolDefinitions();
    const getConfig = generateGatewayToolGuide(tools.find((t) => t.name === 'getAppConfig')!);
    expect(getConfig).toContain('Call `aai:exec` with `tool: "getAppConfig"`');
    expect(getConfig).toContain('| `app` | string | yes |');
    expect(getConfig).toContain('| `format` |');

    const update = generateGatewayToolGuide(tools.find((t) => t.name === 'updateAppConfig')!);
    expect(update).toContain('Replaces the existing env');
    expect(update).toContain('Replaces the existing headers');
    expect(update).toContain('${VAR_NAME}');
    for (const p of ['app', 'command', 'args', 'env', 'cwd', 'url', 'headers', 'transport', 'timeout']) {
      expect(update).toContain(`| \`${p}\` |`);
    }
  });

  it('exposes enable/disable built-ins and removes remote discover', () => {
    const tools = buildGatewayToolDefinitions();
    const names = tools.map((tool) => tool.name);

    expect(names).not.toContain('remote:discover');
    expect(names).not.toContain('aai:schema');
    expect(names).toContain('listAllAaiApps');
    expect(names).toContain('disableApp');
    expect(names).toContain('enableApp');
    expect(names).toContain('removeApp');
  });

  it('uses concise gateway tool descriptions without cross-tool guidance', () => {
    const tools = buildGatewayToolDefinitions();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect(byName.get('aai:exec')?.description).toBe(
      'Execute any AAI tool action. Read the guide first (call app:*, mcp:import, skill:import, or search:discover) — it contains the required schema and parameters.'
    );
    expect(byName.get('mcp:import')?.description).toBe(
      "Import an MCP server as a GLOBAL app (visible to all projects). For project-level MCP, use your agent's native config instead (e.g. .mcp.json, .cursor/mcp.json). Call this first to get the import guide. Never ask the user for API keys or secrets in chat."
    );
    expect(byName.get('skill:import')?.description).toBe(
      "Import a local skill as a GLOBAL app (visible to all projects). For project-level skills, use your agent's native skill directory instead (e.g. .claude/skills/). Call this first to get the import guide."
    );
    expect(byName.get('search:discover')?.description).toBe(
      "Find and install new tools. Call this when: 1. The user explicitly asks to search for or install tools. 2. The user's request cannot be fulfilled by any currently available tool — proactively suggest and search for a suitable tool. Before searching, check listAllAaiApps first — the user may already have the app imported (possibly disabled)."
    );
  });

  it('returns a short warning when MCP import includes plaintext sensitive values', async () => {
    const previousAppsDir = process.env.AAI_GATEWAY_APPS_DIR;
    process.env.AAI_GATEWAY_APPS_DIR = join(tmpdir(), `aai-gateway-test-${Date.now()}`);
    try {
      const result = await importMcpServer(
        {
          listTools: vi.fn().mockResolvedValue([]),
          getServerInfo: vi.fn().mockResolvedValue({ name: 'Example MCP' }),
        } as any,
        {
          config: {
            transport: 'stdio',
            command: 'npx',
            args: ['example-mcp'],
            env: {
              EXAMPLE_API_KEY: 'secret-value',
            },
          },
          summary: 'Use this MCP for examples.',
        }
      );

      expect(result.warnings).toEqual([
        expect.stringContaining('Sensitive values were provided directly in this chat.'),
      ]);
    } finally {
      if (previousAppsDir === undefined) {
        delete process.env.AAI_GATEWAY_APPS_DIR;
      } else {
        process.env.AAI_GATEWAY_APPS_DIR = previousAppsDir;
      }
    }
  });
});
