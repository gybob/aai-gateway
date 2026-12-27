/**
 * MCP Server
 *
 * Thin protocol layer — handles MCP request/response serialization
 * and delegates all business logic to Gateway (core/gateway.ts).
 */

import { hasTaskClientCapabilityV2 } from '@modelcontextprotocol/ext-tasks/core/v2';
import {
  Server,
  ProtocolError,
  type ListToolsResult,
  type CallToolResult,
} from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { Gateway, type GatewayTextResult } from '../core/gateway.js';
import { normalizeArgumentsWithSchema } from '../core/parsers.js';
import { AaiError } from '../errors/errors.js';
import { getAcpExecutor } from '../executors/acp.js';
import { actor } from '../utils/audit.js';
import { logger } from '../utils/logger.js';
import { AAI_GATEWAY_NAME, AAI_GATEWAY_VERSION } from '../version.js';

import { installTasks, TaskTransport } from './tasks.js';

const TOOLS_CHANGING_OPERATIONS = new Set([
  'mcp:import',
  'skill:import',
  'disableApp',
  'enableApp',
  'removeApp',
  'updateAppConfig',
]);

export class AaiGatewayServer {
  private readonly servers = new Set<Server>();
  private readonly gateway = new Gateway();

  private stopGenerationWatcher?: () => void;
  private shuttingDown = false;

  attach(transport: TaskTransport): void {
    const unsubscribe = getAcpExecutor().events.subscribe((e) => transport.deliver(e));
    let active: Server | undefined;
    serveStdio(
      ({ era }) => {
        if (active) this.servers.delete(active);
        const server = new Server(
          { name: AAI_GATEWAY_NAME, version: AAI_GATEWAY_VERSION },
          {
            capabilities: {
              tools: { listChanged: true },
              logging: {},
              ...(era === 'modern' ? { extensions: { 'io.modelcontextprotocol/tasks': {} } } : {}),
              ...(process.env.AAI_CLAUDE_CHANNEL === '1'
                ? { experimental: { 'claude/channel': {} } }
                : {}),
            },
          }
        );
        active = server;
        this.servers.add(server);
        this.setupHandlers(server, transport, era === 'modern');
        return server;
      },
      { transport, onerror: (error) => logger.warn({ err: error }, 'MCP transport error') }
    );
    const close = transport.onclose;
    transport.onclose = (): void => {
      transport.disposeWatches();
      unsubscribe();
      if (active) this.servers.delete(active);
      close?.();
    };
  }

  async initialize(): Promise<void> {
    await this.gateway.initialize();
    this.stopGenerationWatcher = await this.gateway.startGenerationWatcher(() => {
      void this.notifyToolsListChanged();
    });
  }

  async start(): Promise<void> {
    await this.initialize();
    this.attach(new TaskTransport());
    logger.info('AAI Gateway started (stdio)');

    // The gateway lives exactly as long as its client. The stdio transport does not
    // notice when the client goes away, so watch stdin ourselves: EOF means the client
    // closed the pipe or exited. Without this the gateway and every downstream process
    // it spawned (ACP agents, stdio MCP servers) are orphaned and keep running.
    process.stdin.once('end', () => void this.shutdown('stdin closed'));
    process.stdin.once('close', () => void this.shutdown('stdin closed'));
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      process.once(signal, () => void this.shutdown(signal));
    }
  }

  async shutdown(reason: string): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    logger.info({ reason }, 'AAI Gateway shutting down');
    let exitCode = 0;
    try {
      this.stopGenerationWatcher?.();
      await this.gateway.shutdown();
    } catch (err) {
      logger.error({ err }, 'AAI Gateway shutdown failed');
      exitCode = 1;
    }
    process.exit(exitCode);
  }

  // ============================================================
  // MCP Protocol Handlers
  // ============================================================

  private setupHandlers(server: Server, transport: TaskTransport, modern: boolean): void {
    const connectionId = transport.connectionId;
    const callerFor = (
      envelope?: Record<string, unknown>
    ): ReturnType<Gateway['createCallerContext']> =>
      this.gateway.createCallerContext(
        (envelope?.['io.modelcontextprotocol/clientInfo'] as
          | { name: string; version: string }
          | undefined) ?? server.getClientVersion()
      );
    if (modern)
      installTasks(server, transport, async (app, tool, args, env) => {
        const caller = callerFor(env);
        const response = await actor.run({ connectionId, client: caller.id, via: 'form' }, () =>
          this.gateway.handleExec('task', app, tool, args, caller)
        );
        const body = response.structuredContent;
        if (!body?.success)
          throw new ProtocolError(-32602, String(body?.error ?? 'Task unavailable'));
        if (typeof args.turnId === 'string') transport.allow(args.turnId);
        return body.data as Record<string, unknown>;
      });
    server.setRequestHandler('tools/list', async (_request, ctx) => {
      const tools = await this.gateway.listTools(callerFor(ctx.mcpReq.envelope));
      return { tools } as ListToolsResult;
    });
    server.setRequestHandler('tools/call', async (request, ctx) => {
      const { name, arguments: rawArgs } = request.params;
      const caller = callerFor(ctx.mcpReq.envelope);

      // Normalize args against tool schema if available
      const toolDef = this.gateway.getGatewayToolDefinition(name);
      const args = toolDef
        ? (normalizeArgumentsWithSchema(rawArgs, toolDef.inputSchema) as
            | Record<string, unknown>
            | undefined)
        : rawArgs;

      // app:<id> → guide
      if (name.startsWith('app:')) {
        return this.toCallToolResult(await this.gateway.handleAppGuide(name.slice(4), caller));
      }

      // aai:exec → dispatch
      if (name === 'aai:exec') {
        const payload = args as { app?: string; tool: string; args?: Record<string, unknown> };
        const result = await actor.run({ connectionId, client: caller.id, via: 'tool' }, () =>
          this.gateway.handleExec(
            ctx.mcpReq.id,
            payload.app,
            payload.tool,
            payload.args ?? {},
            caller
          )
        );
        if (payload.tool === 'turn/watch' && result.structuredContent?.success) {
          const data = result.structuredContent.data as Record<string, unknown>;
          const reason =
            payload.args?.background !== true
              ? 'background_not_requested'
              : !modern
                ? 'legacy_handshake'
                : !hasTaskClientCapabilityV2({ _meta: ctx.mcpReq.envelope })
                  ? 'tasks_capability_missing'
                  : undefined;
          if (reason && data?.watchMode === 'poll') {
            const body = {
              ...result.structuredContent,
              data: { ...data, watchFallbackReason: reason },
            };
            return this.toCallToolResult({
              ...result,
              structuredContent: body,
              text: JSON.stringify(body, null, 2),
            });
          }
        }
        if (
          result.structuredContent?.success === false &&
          (payload.tool === 'turn/resume' ||
            ['session/resume', 'session/status', 'session/forget'].includes(payload.tool) ||
            (payload.tool === 'turn/start' &&
              ['session_not_found', 'session_restore_failed'].includes(
                String(result.structuredContent.code)
              )))
        ) {
          return this.toCallToolResult({ ...result, isError: true });
        }
        if (['turn/status', 'turn/result', 'turn/wait', 'turn/poll'].includes(payload.tool)) {
          const id = (result.structuredContent?.data as Record<string, unknown>)?.taskId;
          if (typeof id === 'string') transport.allow(id);
        }
        if (['turn/start', 'turn/resume', 'turn/takeover'].includes(payload.tool)) {
          const id = (result.structuredContent?.data as Record<string, unknown>)?.taskId;
          if (typeof id === 'string')
            transport.track(
              id,
              payload.tool !== 'turn/takeover' &&
                (result.structuredContent?.data as Record<string, unknown>)?.reviewRoute !==
                  'parent' &&
                modern &&
                payload.args?.background === true &&
                hasTaskClientCapabilityV2({ _meta: ctx.mcpReq.envelope })
            );
        }
        if (TOOLS_CHANGING_OPERATIONS.has(payload.tool) && !result.isError && !result.guide) {
          await this.gateway.bumpGeneration();
          await this.notifyToolsListChanged();
        }
        return this.toCallToolResult(result);
      }

      // mcp:import / skill:import → always return guide (actual import via aai:exec)
      if (name === 'mcp:import' || name === 'skill:import') {
        return this.toCallToolResult(this.gateway.handleGatewayToolGuide(name));
      }

      // Management tools routed through exec
      if (
        name === 'search:discover' ||
        name === 'listAllAaiApps' ||
        name === 'disableApp' ||
        name === 'enableApp' ||
        name === 'removeApp' ||
        name === 'getAppConfig' ||
        name === 'updateAppConfig'
      ) {
        const toolArgs = args ?? {};
        let result: GatewayTextResult;

        switch (name) {
          case 'search:discover':
            result = this.gateway.handleSearchDiscover(toolArgs);
            break;
          case 'listAllAaiApps':
            result = await this.gateway.handleListAllApps(caller);
            break;
          case 'disableApp':
            result = await this.gateway.handleDisableApp(toolArgs, caller);
            await this.gateway.bumpGeneration();
            await this.notifyToolsListChanged();
            break;
          case 'enableApp':
            result = await this.gateway.handleEnableApp(toolArgs, caller);
            await this.gateway.bumpGeneration();
            await this.notifyToolsListChanged();
            break;
          case 'removeApp':
            result = await this.gateway.handleRemoveApp(toolArgs, caller);
            await this.gateway.bumpGeneration();
            await this.notifyToolsListChanged();
            break;
          case 'getAppConfig':
            result = await this.gateway.handleGetAppConfig(toolArgs);
            break;
          case 'updateAppConfig':
            result = await this.gateway.handleUpdateAppConfig(toolArgs);
            if (!result.guide) {
              await this.gateway.bumpGeneration();
              await this.notifyToolsListChanged();
            }
            break;
          default:
            throw new AaiError('UNKNOWN_TOOL', `Unknown tool: ${name}`);
        }

        return this.toCallToolResult(result);
      }

      throw new AaiError('UNKNOWN_TOOL', `Unknown tool: ${name}`);
    });
  }

  // ============================================================
  // Helpers
  // ============================================================

  private async notifyToolsListChanged(): Promise<void> {
    try {
      await Promise.all([...this.servers].map((s) => s.sendToolListChanged()));
      logger.debug('Sent tools/listChanged notification');
    } catch (error) {
      logger.error({ err: error }, 'Failed to send tools/listChanged notification');
    }
  }

  private toCallToolResult(result: GatewayTextResult): CallToolResult {
    return {
      content: [{ type: 'text', text: result.text }],
      ...(result.isError ? { isError: true } : {}),
      ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
    };
  }
}

export async function createGatewayServer(): Promise<AaiGatewayServer> {
  return new AaiGatewayServer();
}
