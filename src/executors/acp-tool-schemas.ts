import { statuses } from '../core/task-events.js';
import type { ToolSchema } from '../types/capabilities.js';

const session = {
  name: 'session/new',
  description:
    'Create a new persistent session with the agent and get its capabilities. Sessions are tied to the working directory; if you switch directories, create a new session.',
  inputSchema: {
    type: 'object',
    required: ['cwd'],
    properties: {
      cwd: {
        type: 'string',
        description: 'Absolute working directory for the session.',
      },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['sessionId', 'promptCapabilities'],
    properties: {
      sessionId: {
        type: 'string',
        description: 'Persistent session ID for subsequent operations.',
      },
      promptCapabilities: {
        type: 'object',
        description: 'Declares what content block types this agent accepts in subsequent turns.',
        additionalProperties: true,
      },
    },
    additionalProperties: false,
  },
};

const route = {
  type: 'string',
  enum: ['parent', 'native'],
  description:
    'parent uses a task handle and notifications, avoiding native permission forms. native allows MCP forms.',
};
const outputMode = {
  type: 'string',
  enum: ['full', 'final', 'none'],
  description:
    'full (default) returns all content. final returns the last assistant message on completion. none omits output.',
};
const taskFields = {
  outputMode,
  outputFallbackReason: { type: 'string' },
  reviewRoute: route,
  resumedFrom: { type: 'string' },
  reviewTimeouts: { type: 'integer' },
  diagnostic: { type: 'string' },
  waitReason: { type: 'string', enum: ['timeout', 'input_required', 'terminal'] },
  waitedMs: { type: 'integer' },
  taskId: { type: 'string' },
  status: { type: 'string', enum: statuses },
  statusMessage: { type: 'string' },
  phase: { type: 'string' },
  cursor: { type: 'integer' },
  sequence: { type: 'integer' },
  createdAt: { type: 'string' },
  lastUpdatedAt: { type: 'string' },
  app: { type: 'string' },
  done: { type: 'boolean' },
  pollIntervalMs: { type: 'integer' },
  ttlMs: { type: 'integer' },
  truncated: { type: 'boolean' },
  message: { type: 'string' },
};
const waitMs = {
  type: 'integer',
  minimum: 0,
  maximum: 300000,
  description: 'Maximum wait in milliseconds. Use zero for an immediate check.',
};
const turnTools: ToolSchema[] = [
  {
    name: 'turn/watch',
    description:
      'Watch a task until input or termination. With MCP Tasks and background=true returns a separate native monitor. Otherwise returns an immediate snapshot with watchMode=poll and watchFallbackReason.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
        background: { type: 'boolean' },
        until: {
          type: 'array',
          items: { type: 'string', enum: ['input_required', 'completed', 'failed', 'cancelled'] },
          description:
            'Defaults to input and termination. Terminal states always finish the watch.',
        },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        watchMode: { type: 'string', enum: ['poll'] },
        watchFallbackReason: {
          type: 'string',
          enum: ['background_not_requested', 'legacy_handshake', 'tasks_capability_missing'],
        },
      },
    },
  },

  {
    name: 'turn/takeover',
    description:
      'Claim notifications and approval handling for an active task on this trusted connection. Inspect the returned pending inputs immediately.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: { taskId: { type: 'string' }, notification: { type: 'object' } },
    },
    outputSchema: { type: 'object' },
  },
  {
    name: 'turn/resume',
    description:
      'After inspecting an interrupted task and side effects, submit a NEW prompt in a new session once. Never replays the interrupted request.',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'reviewed', 'sessionId', 'prompt'],
      properties: {
        taskId: { type: 'string' },
        outputMode,
        reviewed: { type: 'boolean', const: true },
        sessionId: { type: 'string' },
        prompt: { type: 'array' },
        background: { type: 'boolean' },
        notification: { type: 'object' },
        reviewRoute: route,
      },
    },
    outputSchema: { type: 'object' },
  },

  ...['status', 'result', 'wait', 'list'].map((method, i) => ({
    name: 'turn/' + method,
    description: [
      'Read current status and pending permissions immediately without consuming output.',
      'Read the complete output accumulated so far. Safe to repeat.',
      'Wait for input_required or a terminal status, ignoring progress. Defaults to 30 seconds.',
      'List this app’s tasks, optionally filtered by sessionId.',
    ][i],
    inputSchema: {
      type: 'object',
      ...(method === 'list'
        ? { properties: { sessionId: { type: 'string' } } }
        : {
            anyOf: [{ required: ['taskId'] }, { required: ['turnId'] }],
            properties: {
              taskId: { type: 'string' },
              turnId: { type: 'string' },
              ...(['wait', 'result'].includes(method) ? { outputMode } : {}),
              ...(method === 'wait' ? { timeoutMs: waitMs } : {}),
            },
          }),
    },
    outputSchema: {
      type: 'object',
      properties: method === 'list' ? { tasks: { type: 'array' } } : taskFields,
    },
  })),
  {
    name: 'turn/start',
    description:
      'Start a new turn on an existing session. Send a prompt and get a turnId for polling results. Use turn/poll to read the response.',
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'prompt'],
      properties: {
        sessionId: {
          type: 'string',
          description: 'Session ID from session/new, session/list, or one the agent already has.',
        },
        outputMode,
        reviewRoute: route,
        background: { type: 'boolean', description: 'Request an MCP task when supported.' },
        notification: {
          type: 'object',
          description:
            'Optional {mode: auto | poll | channel | webhook, events: TaskStatus[]}. No URLs.',
        },
        prompt: {
          type: 'array',
          description:
            'Content blocks for this turn, e.g. [{"type":"text","text":"..."}]. Types must match the session capabilities.',
        },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['turnId', 'taskId', 'status', 'sessionId', 'state'],
      properties: {
        ...taskFields,
        turnId: {
          type: 'string',
          description: 'Gateway-managed turn ID for polling and cancellation.',
        },
        sessionId: {
          type: 'string',
          description: 'The session this turn belongs to.',
        },
        state: {
          type: 'string',
          enum: ['running'],
          description: 'Initial state indicating the turn was accepted.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'turn/poll',
    description:
      'Poll a turn for incremental output. Waits up to 30 seconds for new content. Returns done=true when the turn finishes.',
    inputSchema: {
      type: 'object',
      required: ['turnId'],
      properties: {
        cursor: { type: 'integer', minimum: 0 },
        timeoutMs: waitMs,
        turnId: {
          type: 'string',
          description: 'The turn ID returned by turn/start.',
        },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['turnId', 'taskId', 'status', 'sessionId', 'done', 'state', 'content'],
      properties: {
        ...taskFields,
        turnId: {
          type: 'string',
          description: 'Gateway-managed turn ID.',
        },
        sessionId: {
          type: 'string',
          description: 'Session ID that owns this turn.',
        },
        done: {
          type: 'boolean',
          description: 'When true, the turn has finished. Stop polling.',
        },
        state: {
          type: 'string',
          enum: ['running', 'waiting_permission', 'completed', 'failed', 'cancelled'],
          description: 'Turn lifecycle state managed by the gateway.',
        },
        message: {
          type: 'string',
          description: 'Human-readable explanation of the current state.',
        },
        content: {
          type: 'array',
          description:
            'New incremental content blocks produced since the last poll. Empty if no new content yet.',
          items: {
            type: 'object',
            additionalProperties: true,
          },
        },
        permissionRequests: {
          type: 'array',
          description:
            'Present only when state=waiting_permission. Permission requests from the agent. Respond to each via turn/respondPermission.',
          items: {
            type: 'object',
            required: ['permissionId', 'title', 'options'],
            properties: {
              permissionId: {
                type: 'string',
                description: 'Opaque permission request ID.',
              },
              title: {
                type: 'string',
                description: 'Short title describing what the agent wants to do.',
              },
              description: {
                type: 'string',
                description: 'Optional user-facing detail for the permission request.',
              },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['id', 'label'],
                  properties: {
                    id: {
                      type: 'string',
                      description: 'Option ID to pass in turn/respondPermission.decision.optionId.',
                    },
                    label: {
                      type: 'string',
                      description: 'User-facing permission option label.',
                    },
                    kind: {
                      type: 'string',
                      description: 'ACP permission kind as reported by the adapter.',
                    },
                  },
                  additionalProperties: false,
                },
              },
            },
            additionalProperties: false,
          },
        },
        stopReason: {
          type: ['string', 'null'],
          description: 'Why the turn stopped. Present when done=true.',
        },
        error: {
          type: ['object', 'null'],
          description: 'Present only when state=failed.',
          required: ['code', 'message'],
          properties: {
            data: {},
            code: {
              type: 'string',
            },
            message: {
              type: 'string',
            },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'turn/respondPermission',
    description:
      'Respond to a permission request that was surfaced during polling. Use the permissionId and one of the listed option IDs.',
    inputSchema: {
      type: 'object',
      required: ['turnId', 'permissionId', 'decision'],
      properties: {
        turnId: {
          type: 'string',
          description: 'The turn ID returned by turn/start.',
        },
        permissionId: {
          type: 'string',
          description: 'The permission request ID returned by turn/poll.',
        },
        decision: {
          type: 'object',
          required: ['type'],
          properties: {
            type: {
              type: 'string',
              enum: ['select', 'cancel'],
              description: 'Use select to choose an option, or cancel to reject the request.',
            },
            optionId: {
              type: 'string',
              description:
                'Required when type=select. Must match one of the permissionRequest.options[].id.',
            },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['turnId', 'accepted'],
      properties: {
        turnId: {
          type: 'string',
        },
        accepted: {
          type: 'boolean',
          description:
            'True when the response was accepted and forwarded. False if the permission expired or the turn finished.',
        },
        reason: {
          type: 'string',
          enum: ['expired', 'turn_finished'],
          description: 'Present when accepted=false. Why the response was not forwarded.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'turn/cancel',
    description:
      'Cancel a queued or running turn. Queued turns are cancelled immediately; running turns are cancelled by the agent.',
    inputSchema: {
      type: 'object',
      required: ['turnId'],
      properties: {
        turnId: {
          type: 'string',
          description: 'The turn ID returned by turn/start.',
        },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['turnId', 'accepted'],
      properties: {
        turnId: {
          type: 'string',
        },
        ...taskFields,
        sessionId: { type: 'string' },
        state: { type: 'string' },
        stopReason: {},
        error: {},
        accepted: {
          type: 'boolean',
          description: 'True when the cancellation was accepted.',
        },
      },
      additionalProperties: false,
    },
  },
];

export const CODEX_APPROVAL_MODES = {
  auto: 'agent',
  parent: 'workspace-write',
} as const;

const sessionTools: ToolSchema[] = ['list', 'status', 'resume', 'forget'].map((method, i) => ({
  name: 'session/' + method,
  description: [
    'List sessions this worker registered plus conversations the agent itself already stores (status=external). Continue any of them with turn/start.',
    'Check whether a registered session is online or recoverable.',
    'Reopen a registered session without replaying a prompt. turn/start also restores it automatically.',
    'Forget an idle registration on this worker. The adapter history is retained.',
  ][i],
  inputSchema: {
    type: 'object',
    ...(method === 'list'
      ? { properties: {} }
      : { required: ['sessionId'], properties: { sessionId: { type: 'string', minLength: 1 } } }),
  },
  outputSchema: { type: 'object' },
}));
export const ACP_TOOL_SCHEMAS: ToolSchema[] = [session, ...sessionTools, ...turnTools];
const codexSession: ToolSchema = {
  ...session,
  description:
    session.description +
    ' Choose approvalPolicy=auto for Codex review or parent for caller review.',
  inputSchema: {
    ...session.inputSchema,
    properties: {
      ...session.inputSchema.properties,
      approvalPolicy: {
        type: 'string',
        enum: Object.keys(CODEX_APPROVAL_MODES),
        description:
          'Omit to keep the adapter default. Both policies retain the workspace sandbox.',
      },
    },
  },
};

const codexMode: ToolSchema = {
  name: 'session/set_mode',
  description:
    'Change an idle Codex session. Use agent for automatic review, workspace-write for caller review, or read-only to restrict writes.',
  inputSchema: {
    type: 'object',
    required: ['sessionId', 'modeId'],
    properties: {
      sessionId: { type: 'string', minLength: 1 },
      modeId: { type: 'string', enum: [...Object.values(CODEX_APPROVAL_MODES), 'read-only'] },
    },
    additionalProperties: false,
  },
  outputSchema: { type: 'object' },
};

const codexTools: ToolSchema[] = [
  codexSession,
  codexMode,
  ...sessionTools,
  ...turnTools.map((tool) =>
    tool.name !== 'turn/start'
      ? tool
      : {
          ...tool,
          inputSchema: {
            ...tool.inputSchema,
            properties: {
              ...(tool.inputSchema.properties as Record<string, unknown>),
              approvalPolicy: {
                type: 'string',
                enum: ['auto', 'parent'],
                description: 'Change an idle session before starting. Persists for later turns.',
              },
            },
          },
        }
  ),
];

export function acpToolSchemas(appId: string): ToolSchema[] {
  return appId === 'codex' ? codexTools : ACP_TOOL_SCHEMAS;
}
