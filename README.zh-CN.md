[English](README.md) | 简体中文 | [日本語](README.ja.md) | [한국어](README.ko.md)

---

# AAI Gateway：统一管理 MCP 工具和 Skill，跨 AI Agent 共享，上下文 Token 节省 99%

[![npm version](https://img.shields.io/npm/v/aai-gateway)](https://www.npmjs.com/package/aai-gateway)
[![license](https://img.shields.io/npm/l/aai-gateway)](./LICENSE)

---

## 它是什么

**AAI** = **Agent App Interface**

AAI Gateway 是 Agent App 的交互网关。

什么是 **Agent App**？Agent App 是 Agent 可以使用的能力集合。例如：

- 一个 **MCP Server** 就是一个 Agent App —— 它提供一组工具
- 一个 **Skill 技能包** 也是一个 Agent App —— 它提供一项或多项技能

在 AAI Gateway 中，它们被抽象为 **Agent App** 统一管理，一次导入，所有 AI Agent 立即可用。

---

## 它解决什么问题

### Context 膨胀

传统方式：10 个 MCP × 5 个工具 = **50 份完整 schema ≈ 7500 tokens**，每次对话都要注入。

AAI Gateway：每个 Agent App 只需**不到 50 tokens 的摘要**，Agent 需要时再按需加载详情。**Token 节省 99%。**

### 找工具麻烦

传统方式：翻 GitHub → 看 README → 复制 JSON 配置 → 调试连接 → 重启 Agent。

AAI Gateway：**对 Agent 说"用 AAI 搜索 xxx"，自动搜索、安装、立即可用**。

> "用 AAI 搜索一个浏览器操控工具"
>
> → 搜索 → 找到 Playwright MCP → Agent 总结一句话作为 Agent App 摘要 → 安装 → 立即可用，无需重启

> "用 AAI 搜索一个 PPT 制作技能"
>
> → 搜索 → 找到 PPT Skill → 使用技能描述作为 Agent App 摘要 → 安装 → 立即可用，无需重启

### 重复配置

Claude Code、Codex、OpenCode 各配一遍？通过 AAI Gateway 导入一次，所有 Agent 立即共享。

---

## 快速开始（30 秒）

**Claude Code：**

```bash
claude mcp add --scope user --transport stdio aai-gateway -- npx -y aai-gateway
```

**Codex：**

```bash
codex mcp add aai-gateway -- npx -y aai-gateway
```

**OpenCode** — 添加到 `~/.config/opencode/opencode.json`：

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

**[OpenClaw](https://openclaw.ai)：**

```bash
openclaw plugins install openclaw-aai-gateway-plugin
```

装好之后，直接对 Agent 说你想做什么就行。

---

## 内置工具

| 工具 | 说明 |
|------|------|
| `search:discover` | 自然语言搜索并安装新工具 |
| `mcp:import` | 导入一个 MCP Server 作为 Agent App |
| `skill:import` | 导入一个 Skill 技能包作为 Agent App |
| `listAllAaiApps` | 列出所有已注册的 Agent App |
| `enableApp` / `disableApp` | 按 Agent 启用或禁用 Agent App |
| `removeApp` | 移除一个 Agent App |
| `aai:exec` | 执行 Agent App 内的具体工具 |

每个已导入的 Agent App 会生成一个 **`app:<app-id>`** 工具，调用时返回完整的操作指南和工具列表。

### 预置 Agent App（本地已安装才会自动发现）

| App ID | 名称 | 说明 |
|--------|------|------|
| `claude` | Claude Code | AI 编码助手，代码编辑、分析和开发 |
| `codex` | Codex | OpenAI 驱动的 AI 编码助手 |
| `opencode` | OpenCode | AI 开发助手，编辑文件、运行命令 |

---

## 后台任务与技能调用

2.0 需要 Node.js 20 或更高版本。先用 `session/new` 创建会话，再将下面的参数传给 `aai:exec`。Codex 建会话时可选 `approvalPolicy: "auto"` 自动审核或 `"parent"` 上游审核，两种模式都保留工作区沙箱。

```json
{
  "app": "codex",
  "tool": "turn/start",
  "args": {
    "sessionId": "<sessionId>",
    "outputMode": "final",
    "prompt": [{ "type": "text", "text": "运行测试并汇总失败原因。" }],
    "background": true,
    "notification": { "mode": "auto" }
  }
}
```

支持 MCP Tasks 的客户端会在后台跟踪任务。其他客户端会收到 `taskId`，可以用 `turn/wait` 等待完成或审批，`turn/poll` 获取进度，`turn/result` 重复读取结果。Codex 建会话时选 `approvalPolicy: "parent"`，或在启动任务时用 `reviewRoute: "parent"` 路由收到的审批请求。此时即使 `background: true` 也会返回任务 ID，跳过原生弹窗。收到 `input_required` 后用 `turn/respondPermission` 回复。支持 MCP Tasks 时，用原任务的 `taskId` 和 `background: true` 调用 `turn/watch`。监听任务在需要审批或原任务结束时完成。查询原任务，审批后按需重新监听。能否自动唤醒模型取决于宿主。

监听结果中的 `watchId` 标识监听任务。审批和读取结果时用原任务的 `observed.taskId`。如果收到 `watchMode=poll`，可查看 `watchFallbackReason` 了解原因。用 `aai-gateway service logs NAME watchId=ID` 查询监听日志。

在 `turn/start` 或 `turn/result` 传 `outputMode: "final"` 只读最后一条答复。在 `turn/wait` 传 `"none"` 可省去正文。默认值为 `"full"`。无法识别消息边界时，`final` 返回完整正文，并用 `outputFallbackReason` 说明原因。

从 2.3 起，在同名后台服务上使用新登记的 `sessionId` 调用 `turn/start`，网关会在适配器支持时自动恢复会话。可用 `session/list` 和 `session/status` 查看登记，用 `session/resume` 主动恢复，用 `session/forget` 移除空闲会话登记。中断的任务不会自动重跑。

Unix 和 Node.js 22.13+ 环境下，建议使用 `npx -y aai-gateway --connect`。不同 MCP 客户端名称各用一个服务，同名会话复用。要进一步隔离可指定不同服务名，只有明确共享时才统一使用 `--connect work`。用 `aai-gateway service list` 查看连接和任务归属。服务崩溃后连接会自动重建，不重放工具调用。请用 `turn/list` 检查中断任务并重新监听。

导入技能时保留原始文件。按本机安装方式直接调用原生 MCP 工具，或查询 `app:<id>` 后通过 `aai:exec` 调用。同一操作只走一条路径。[通知与恢复说明](docs/architecture.md#async-tasks)

---

## 架构

![架构图](images/architecture.zh-CN.svg)

---

## 开发者：让你的 Agent App 被自动发现

创建 `aai.json` 描述文件，提交到 `src/discovery/descriptors/`，用户本地满足 `discovery.checks` 条件时，Agent 会自动发现你的 Agent App。

```json
{
  "schemaVersion": "2.0",
  "version": "1.0.0",
  "app": {
    "name": { "default": "My App", "zh-CN": "我的应用" }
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
    "summary": "当用户想要做 X 时使用。"
  }
}
```

`discovery.checks` 支持三种检查：`command`（命令是否存在）、`file`（文件是否存在）、`path`（目录是否存在）。

支持的协议：`mcp`、`skill`、`acp-agent`

欢迎 [提交 PR](../../pulls) 贡献新的 Agent App 描述文件，或 [开 Issue](../../issues) 反馈问题。
