/**
 * Gateway Tool Definitions
 *
 * Defines the MCP tool schemas exposed by AAI Gateway.
 * Separated from protocol handling for clarity.
 */

import { getDotenvPath } from '../utils/dotenv.js';

import { EXPOSURE_LIMITS, IMPORT_LIMITS } from './importer.js';
import {
  SEARCH_DISCOVER_TOOL_NAME,
  searchDiscoverInputSchema,
} from './search-guidance.js';
import { skillRouting } from './skill-routing.js';

export interface GatewayToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  listInputSchema?: Record<string, unknown>;
}

export function buildGatewayToolDefinitions(): GatewayToolDefinition[] {
  return [
    {
      name: 'aai:exec',
      description:
        'Execute any AAI tool action. Read the guide first (call app:*, mcp:import, skill:import, or search:discover) — it contains the required schema and parameters.',
      inputSchema: {
        type: 'object',
        properties: {
          app: {
            type: 'string',
            description: 'Required for app tools, omit or use "gateway" for gateway tools.',
          },
          tool: {
            type: 'string',
            description: 'Tool name within the app, not prefixed with app id.',
          },
          args: {
            type: 'object',
            additionalProperties: true,
            description: 'Arguments for the selected tool.',
          },
        },
        required: ['tool'],
      },
    },
    {
      name: 'mcp:import',
      description: 'Import an MCP server as a GLOBAL app (visible to all projects). For project-level MCP, use your agent\'s native config instead (e.g. .mcp.json, .cursor/mcp.json). Call this first to get the import guide. Never ask the user for API keys or secrets in chat.',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: `Optional. Display name for the imported app. Maximum length: ${IMPORT_LIMITS.nameLength} characters.`,
          },
          transport: {
            type: 'string',
            enum: ['streamable-http', 'sse'],
            description:
              'Optional. Only used with url for remote MCP imports. Defaults to "streamable-http".',
          },
          command: {
            type: 'string',
            description: `Use this for a local stdio MCP import. The executable to launch. Maximum length: ${IMPORT_LIMITS.commandLength} characters.`,
          },
          args: {
            type: 'array',
            items: { type: 'string' },
            description: `Optional for local stdio MCP imports. Command arguments. Maximum ${IMPORT_LIMITS.argCount} items, each at most ${IMPORT_LIMITS.argLength} characters.`,
          },
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: `Optional for local stdio MCP imports. Environment variables. Maximum ${IMPORT_LIMITS.envCount} entries.`,
          },
          cwd: {
            type: 'string',
            description: `Optional for local stdio MCP imports. Working directory. Maximum length: ${IMPORT_LIMITS.cwdLength} characters.`,
          },
          timeout: {
            type: 'integer',
            description: `Optional. MCP tool execution timeout in milliseconds. Default 60000. Maximum: ${IMPORT_LIMITS.timeoutMsMax}.`,
          },
          url: {
            type: 'string',
            description: `Use this for a remote MCP import. The remote MCP endpoint URL. Maximum length: ${IMPORT_LIMITS.urlLength} characters.`,
          },
          headers: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description:
              'Optional for remote MCP imports. HTTP headers (e.g. Authorization). Use ${VAR_NAME} placeholders for sensitive values.',
          },
          summary: {
            type: 'string',
            description: `Optional on first call, required on second. Short English summary. Maximum length: ${EXPOSURE_LIMITS.summaryLength} characters.`,
          },
          enableScope: {
            type: 'string',
            enum: ['current', 'all'],
            description:
              'Optional on first call, required on second. "current" for current agent only, "all" for all agents.',
          },
        },
        examples: [
          {
            name: 'Playwright',
            command: 'npx',
            args: ['@playwright/mcp@latest'],
          },
          {
            name: 'open-websearch',
            command: 'npx',
            args: ['-y', 'open-websearch@latest'],
            env: { MODE: 'stdio', DEFAULT_SEARCH_ENGINE: 'bing' },
            timeout: 30000,
          },
          {
            url: 'https://example.com/mcp',
            summary: 'Use this MCP for Linear issue and project operations.',
            enableScope: 'all',
          },
          {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-filesystem', '/repo'],
            summary: 'Use this MCP for local filesystem operations.',
            enableScope: 'current',
          },
        ],
      },
      listInputSchema: buildGuideOnlyInputSchema(),
    },
    {
      name: 'skill:import',
      description: 'Import a local skill as a GLOBAL app (visible to all projects). For project-level skills, use your agent\'s native skill directory instead (e.g. .claude/skills/). Call this first to get the import guide.',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: `Required. Path to a local directory containing SKILL.md. Maximum length: ${IMPORT_LIMITS.pathLength} characters.`,
          },
        },
        examples: [{ path: '/absolute/path/to/skill' }],
      },
      listInputSchema: buildGuideOnlyInputSchema(),
    },
    {
      name: 'listAllAaiApps',
      description:
        'List imported apps (MCP servers and skills) for the current agent. This does not include built-in tools like search:discover, mcp:import, or skill:import — those are always available.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: 'disableApp',
      description:
        'Disable one app for the current agent only. If you do not know the app id, call listAllAaiApps first to find it.',
      inputSchema: {
        type: 'object',
        properties: {
          app: {
            type: 'string',
            description: 'Required. The app id to disable. Use listAllAaiApps to look up available app ids.',
          },
        },
        required: ['app'],
      },
    },
    {
      name: 'enableApp',
      description:
        'Enable or re-enable an app for the current agent. When the user asks to enable, start, turn on, or use a specific app by name, call listAllAaiApps first to check if it is already imported before searching for new tools.',
      inputSchema: {
        type: 'object',
        properties: {
          app: {
            type: 'string',
            description: 'Required. The app id to re-enable. Use listAllAaiApps to look up available app ids.',
          },
        },
        required: ['app'],
      },
    },
    {
      name: 'removeApp',
      description:
        'Remove one AAI Gateway managed import from all agents. If you do not know the app id, call listAllAaiApps first to find it.',
      inputSchema: {
        type: 'object',
        properties: {
          app: {
            type: 'string',
            description: 'Required. The imported app id to remove globally. Use listAllAaiApps to look up available app ids.',
          },
          confirm: {
            type: 'boolean',
            description:
              'Required. Must be true only after the agent explains the global impact and the user explicitly confirms.',
          },
        },
        required: ['app', 'confirm'],
      },
    },
    {
      name: 'getAppConfig',
      description:
        'Show an imported app\'s configuration and install snippets (secrets masked). Call with no args for the parameter guide.',
      listInputSchema: buildGuideOnlyInputSchema(),
      inputSchema: {
        type: 'object',
        properties: {
          app: {
            type: 'string',
            description: 'Required. The app id. Use listAllAaiApps to look up available app ids.',
          },
          format: {
            type: 'string',
            enum: ['aai', 'mcp-json', 'all'],
            description:
              'Optional. Install snippet format. "aai" = aai-gateway mcp:import args (recipient also uses aai-gateway), "mcp-json" = standard mcpServers JSON (Claude .mcp.json / Cursor), "all" = both. Defaults to "all". MCP only; skills have no install snippet.',
          },
        },
        required: ['app'],
      },
    },
    {
      name: 'updateAppConfig',
      description:
        'Update an imported MCP server\'s configuration (partial update). Call with no args for the parameter guide.',
      listInputSchema: buildGuideOnlyInputSchema(),
      inputSchema: {
        type: 'object',
        properties: {
          app: {
            type: 'string',
            description: 'Required. The MCP app id to update. Use listAllAaiApps to look it up.',
          },
          command: {
            type: 'string',
            description: 'stdio MCP only. New executable, e.g. "npx", "uvx".',
          },
          args: {
            type: 'array',
            items: { type: 'string' },
            description: 'stdio MCP only. New command arguments. Replaces the existing args.',
          },
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description:
              'stdio MCP only. New environment variables. Replaces the existing env. Use ${VAR_NAME} placeholders for secrets (stored in the AAI env file), never paste raw keys.',
          },
          cwd: {
            type: 'string',
            description: 'stdio MCP only. New working directory.',
          },
          timeout: {
            type: 'integer',
            description: 'Tool execution timeout in milliseconds.',
          },
          url: {
            type: 'string',
            description: 'remote MCP only. New endpoint URL.',
          },
          headers: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description:
              'remote MCP only. New HTTP headers. Replaces the existing headers. Use ${VAR_NAME} placeholders for secrets.',
          },
          transport: {
            type: 'string',
            enum: ['streamable-http', 'sse'],
            description: 'remote MCP only. New transport.',
          },
          name: {
            type: 'string',
            description: 'Optional. New display name.',
          },
          summary: {
            type: 'string',
            description: 'Optional. New short English summary of when to use this MCP.',
          },
        },
        required: ['app'],
      },
    },
    {
      name: SEARCH_DISCOVER_TOOL_NAME,
      description:
        'Find and install new tools. Call this when: 1. The user explicitly asks to search for or install tools. 2. The user\'s request cannot be fulfilled by any currently available tool — proactively suggest and search for a suitable tool. Before searching, check listAllAaiApps first — the user may already have the app imported (possibly disabled).',
      inputSchema: searchDiscoverInputSchema,
      listInputSchema: buildGuideOnlyInputSchema(),
    },
  ];
}

function buildGuideOnlyInputSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {},
    additionalProperties: false,
  };
}

export function getGatewayToolDefinition(toolName: string): GatewayToolDefinition | undefined {
  return buildGatewayToolDefinitions().find((tool) => tool.name === toolName);
}

export function isGatewayExecutionTool(toolName: string): boolean {
  return (
    toolName === 'mcp:import' ||
    toolName === 'skill:import' ||
    toolName === SEARCH_DISCOVER_TOOL_NAME ||
    toolName === 'listAllAaiApps' ||
    toolName === 'disableApp' ||
    toolName === 'enableApp' ||
    toolName === 'removeApp' ||
    toolName === 'getAppConfig' ||
    toolName === 'updateAppConfig'
  );
}

export function generateGatewayToolGuide(tool: GatewayToolDefinition): string {
  if (tool.name === 'mcp:import') {
    return generateMcpImportGuide(tool);
  }
  if (tool.name === 'skill:import') {
    return generateSkillImportGuide(tool);
  }

  const examples = extractGuideExamples(tool.inputSchema, tool.name);
  return [
    `# ${tool.name}`,
    '',
    `> Call \`aai:exec\` with \`tool: "${tool.name}"\` and the parameters below as \`args\`. Calling \`${tool.name}\` directly only returns this guide.`,
    '',
    ...renderSchemaParameters(tool.inputSchema),
    ...(examples.length > 0
      ? [
          '',
          '## Example',
          '',
          ...examples.flatMap((example) => [
            '```json',
            JSON.stringify({ tool: 'aai:exec', args: { tool: tool.name, args: example } }),
            '```',
            '',
          ]),
        ]
      : []),
  ].join('\n');
}

// A compact parameter table derived from the full JSON schema, so guide-only tools still
// document their parameters without shipping the schema on every tools/list.
function renderSchemaParameters(schema: Record<string, unknown>): string[] {
  const props = schema.properties;
  if (!props || typeof props !== 'object') return [];
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const rows = Object.entries(props as Record<string, Record<string, unknown>>).map(
    ([name, p]) =>
      `| \`${name}\` | ${parameterType(p)} | ${required.has(name) ? 'yes' : 'no'} | ${
        typeof p.description === 'string' ? p.description.replaceAll('\n', ' ') : ''
      } |`
  );
  return [
    '| Parameter | Type | Required | Description |',
    '|-----------|------|----------|-------------|',
    ...rows,
  ];
}

function parameterType(p: Record<string, unknown>): string {
  if (Array.isArray(p.enum)) return p.enum.map((v) => `\`${JSON.stringify(v)}\``).join(' \\| ');
  return typeof p.type === 'string' ? p.type : 'object';
}

function generateSkillImportGuide(tool: GatewayToolDefinition): string {
  const example = {
    tool: 'aai:exec',
    args: {
      tool: 'skill:import',
      args: { path: '/absolute/path/to/skill-directory', enableScope: 'all' },
    },
  };

  return [
    `# ${tool.name}`,
    '',
    '> **Important**: Do NOT call `skill:import` directly with arguments. It will only return this guide.',
    '> To perform the actual import, you must call the `aai:exec` tool (another tool in this same MCP server).',
    '',
    '## Global vs Project-Level Skills',
    '',
    '`skill:import` imports a skill **globally** — it becomes visible across all projects.',
    'Use this for skills that are not tied to any specific project (e.g. a universal code review workflow).',
    '',
    'For **project-level** skills that only apply to a specific codebase, use your agent\'s native skill directory instead:',
    '',
    '| Agent | Project-level skill path |',
    '|-------|------------------------|',
    '| Claude Code | `.claude/skills/<name>/SKILL.md` |',
    '| Cursor | `.cursor/skills/<name>/SKILL.md` |',
    '| Codex CLI | `.codex/skills/<name>/SKILL.md` |',
    '| VS Code Copilot | `.github/prompts/<name>.prompt.md` |',
    '| Windsurf | `.windsurf/workflows/<name>.md` |',
    '| Cline | `.clinerules/workflows/<name>.md` |',
    '',
    'Project-level skills support slash-command invocation (`/name`) and are version-controlled with the repo.',
    '',
    '## MCP tools referenced by a skill',
    '',
    skillRouting,
    '',
    '## How to Import a Global Skill',
    '',
    'The `aai:exec` tool accepts three parameters: `app`, `tool`, and `args`.',
    'For this import, leave `app` empty, set `tool` to `"skill:import"`, and pass the skill directory path in `args`.',
    '',
    '**Before importing**, ask the user whether this skill should be enabled for the current agent only or for all agents.',
    '',
    '## Example',
    '',
    '```json',
    JSON.stringify(example),
    '```',
    '',
    '| Parameter | Type | Required | Description |',
    '|-----------|------|----------|-------------|',
    '| `path` | string | yes | Absolute path to a directory containing a `SKILL.md` file |',
    '| `enableScope` | `"current"` \\| `"all"` | no | Enable for current agent or all agents (default: `"current"`) |',
  ].join('\n');
}

function generateMcpImportGuide(tool: GatewayToolDefinition): string {
  const inspectExample = {
    tool: 'aai:exec',
    args: {
      tool: 'mcp:import',
      args: {
        command: 'npx',
        args: ['-y', '@brave/brave-search-mcp-server'],
        timeout: 60000,
        name: 'brave-search',
      },
    },
  };

  const finalizeExample = {
    tool: 'aai:exec',
    args: {
      tool: 'mcp:import',
      args: {
        command: 'npx',
        args: ['-y', '@brave/brave-search-mcp-server'],
        timeout: 60000,
        name: 'brave-search',
        summary: 'Use this MCP for Brave web search.',
        enableScope: 'all',
      },
    },
  };

  const envFile = getDotenvPath();

  return [
    `# ${tool.name}`,
    '',
    '> Call `aai:exec` with `tool: "mcp:import"` and the parameters below as `args`. Calling `mcp:import` directly only returns this guide.',
    '',
    'Imports an MCP server **globally** for all projects and agents. For project-level MCP use the agent\'s native config (`.mcp.json`, `.cursor/mcp.json`, `.codex/config.toml`).',
    '',
    '## Two-phase import',
    '',
    'Phase 1 — inspect (no `summary`/`enableScope`):',
    '```json',
    JSON.stringify(inspectExample),
    '```',
    '',
    'Phase 2 — finalize, same config plus:',
    '```json',
    JSON.stringify(finalizeExample),
    '```',
    '',
    '| Parameter | Type | Required | Description |',
    '|-----------|------|----------|-------------|',
    '| `command` | string | stdio | Executable only, e.g. `"npx"`, `"uvx"`. A JSON array `["npx","-y","pkg"]` becomes `command` + `args`. |',
    '| `args` | string[] | no | Arguments after the executable |',
    '| `env` | object | no | `{ "KEY": "value" }` pairs |',
    '| `cwd` | string | no | Working directory (stdio) |',
    '| `url` | string | remote | Remote MCP endpoint |',
    '| `transport` | string | no | `"streamable-http"` (default) or `"sse"` (remote) |',
    '| `headers` | object | no | HTTP headers (remote). Use `${VAR_NAME}` for secrets. |',
    '| `timeout` | integer | no | Tool timeout in ms (default 60000) |',
    '| `name` | string | no | Display name |',
    '| `summary` | string | phase 2 | Short English description of when to use this MCP |',
    '| `enableScope` | `"current"` \\| `"all"` | phase 2 | Enable for current agent or all agents |',
    '',
    '## API keys',
    '',
    `Secrets live in \`${envFile}\`; reference them as \${VAR_NAME}. If the import reports missing variables: open that file with \`open ${envFile}\`, tell the user the variable names and format, and retry once they have saved the values.`,
    '',
    '> Never ask the user to send API keys or tokens in chat, and never write secrets into files for them.',
  ].join('\n');
}

function extractGuideExamples(
  inputSchema: Record<string, unknown>,
  toolName: string
): Record<string, unknown>[] {
  const rawExamples = inputSchema.examples;
  if (Array.isArray(rawExamples) && rawExamples.length > 0) {
    return rawExamples
      .filter((value): value is Record<string, unknown> => !!value && typeof value === 'object')
      .slice(0, 2);
  }

  if (toolName === 'mcp:import') return [];
  if (toolName === 'listAllAaiApps') return [{}];
  return [];
}
