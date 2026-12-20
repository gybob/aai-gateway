[English](README.md) | [简体中文](README.zh-CN.md) | 日本語 | [한국어](README.ko.md)

---

# AAI Gateway：MCP ツールと Skill を統一管理、AI Agent 間で共有、コンテキストトークン 99% 削減

[![npm version](https://img.shields.io/npm/v/aai-gateway)](https://www.npmjs.com/package/aai-gateway)
[![license](https://img.shields.io/npm/l/aai-gateway)](./LICENSE)

---

## 何ですか

**AAI** = **Agent App Interface**

AAI Gateway は Agent App のインタラクションゲートウェイです。

**Agent App** とは？Agent App は Agent が使用できる能力の集合です。例えば：

- **MCP Server** は一つの Agent App —— ツールのセットを提供
- **Skill パッケージ** も一つの Agent App —— 一つまたは複数のスキルを提供

AAI Gateway では、これらを **Agent App** として統一管理します。一度インポートすれば、すべての AI Agent ですぐに使えます。

---

## 解決する問題

### コンテキスト膨張

従来の方法：10 MCP × 5 ツール = **50 の完全な schema ≈ 7,500 トークン**、毎回の会話に注入。

AAI Gateway：各 Agent App は**50 トークン未満のサマリー**だけで、詳細は必要に応じてロード。**トークン 99% 削減。**

### ツール探しが面倒

従来の方法：GitHub を探す → README を読む → JSON 設定をコピー → 接続をデバッグ → Agent を再起動。

AAI Gateway：**Agent に「AAI で xxx を検索して」と言うだけ — 自動検索・インストール・即利用可能**。

> 「AAI でブラウザ操作ツールを検索して」
>
> → 検索 → Playwright MCP を発見 → Agent が一行の Agent App サマリーを作成 → インストール → 即利用可能、再起動不要

> 「AAI で PPT 作成スキルを検索して」
>
> → 検索 → PPT Skill を発見 → スキル説明を Agent App サマリーとして使用 → インストール → 即利用可能、再起動不要

### 重複設定

Claude Code、Codex、OpenCode で個別に設定？AAI Gateway で一度インポートすれば、すべての Agent で即座に共有。

---

## クイックスタート（30 秒）

**Claude Code：**

```bash
claude mcp add --scope user --transport stdio aai-gateway -- npx -y aai-gateway
```

**Codex：**

```bash
codex mcp add aai-gateway -- npx -y aai-gateway
```

**OpenCode** — `~/.config/opencode/opencode.json` に追加：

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

インストール後、Agent にやりたいことを伝えるだけです。

---

## 組み込みツール

| ツール | 説明 |
|--------|------|
| `search:discover` | 自然言語で新しいツールを検索・インストール |
| `mcp:import` | MCP Server を Agent App としてインポート |
| `skill:import` | Skill パッケージを Agent App としてインポート |
| `listAllAaiApps` | 登録済みのすべての Agent App を一覧表示 |
| `enableApp` / `disableApp` | Agent ごとに Agent App を有効化・無効化 |
| `removeApp` | Agent App を削除 |
| `aai:exec` | Agent App 内の特定ツールを実行 |

インポートされた各 Agent App は **`app:<app-id>`** ツールを生成し、呼び出すと完全な操作ガイドとツールリストを返します。

### プリセット Agent App（ローカルにインストール済みの場合のみ自動検出）

| App ID | 名前 | 説明 |
|--------|------|------|
| `claude` | Claude Code | AI コーディングアシスタント、コード編集・分析・開発 |
| `codex` | Codex | OpenAI 搭載の AI コーディングアシスタント |
| `opencode` | OpenCode | AI 開発アシスタント、ファイル編集・コマンド実行 |

---

## バックグラウンドタスクとスキルの呼び出し

バージョン 2 には Node.js 20 以上が必要です。`session/new` でセッションを作成し、次の引数を `aai:exec` に渡します。Codex では `approvalPolicy: "auto"` で自動審査、`"parent"` で呼び出し元の承認を選べます。どちらもワークスペースのサンドボックスを維持します。

```json
{
  "app": "codex",
  "tool": "turn/start",
  "args": {
    "sessionId": "<sessionId>",
    "outputMode": "final",
    "prompt": [{ "type": "text", "text": "テストを実行して失敗の原因をまとめてください。" }],
    "background": true,
    "notification": { "mode": "auto" }
  }
}
```

MCP Tasks 対応クライアントはタスクを自動で追跡します。ほかのクライアントでは返された `taskId` を使い、`turn/wait` で完了や入力を待ち、`turn/poll` で進捗を取得し、`turn/result` で結果を再取得できます。Codex のセッションで `approvalPolicy: "parent"` を選ぶか、受信した承認要求に `reviewRoute: "parent"` を指定します。`background: true` でもタスク ID が返り、確認画面は開きません。`input_required` には `turn/respondPermission` で応答します。MCP Tasks 対応ホストでは元の `taskId` と `background: true` を指定して `turn/watch` を呼びます。入力待ちまたは終了時に監視タスクが完了します。元の状態を確認し、承認後に必要なら再登録します。自動再開はホストに依存します。

監視結果の `watchId` は監視タスクの ID です。承認と結果の取得には元の `observed.taskId` を使います。`watchMode=poll` の場合は `watchFallbackReason` で理由を確認できます。`aai-gateway service logs NAME watchId=ID` で監視ログを確認できます。

最後の回答だけを取得するには `turn/start` または `turn/result` に `outputMode: "final"` を指定します。`turn/wait` の `"none"` は本文を省きます。既定値は `"full"` です。メッセージの境界が不明な場合、`final` は全文と `outputFallbackReason` を返します。

2.3 以降に登録したセッションは、同じワーカーで元の `sessionId` を使って `turn/start` を呼ぶと、対応アダプターで自動復元されます。`session/list` と `session/status` で登録を確認し、`session/resume` で復元、`session/forget` で待機中の登録を削除できます。中断した作業は自動再実行されません。

Unix と Node.js 22.13 以上では `npx -y aai-gateway --connect` で MCP クライアント名ごとにサービスを分離します。同名のセッションはサービスを共有します。さらに分離する場合は別々の名前を指定し、共有する場合のみ同じ `--connect work` を使います。`aai-gateway service list` で接続とタスクの所有者を確認できます。障害後は呼び出しを再実行せずに再接続します。`turn/list` で中断状態を確認して監視を再登録してください。

スキルの原文は保持されます。導入方法に応じて MCP ツールを直接呼ぶか、`app:<id>` を確認して `aai:exec` を使います。重複実行を避けてください。[通知と復旧](docs/architecture.md#async-tasks)

---

## アーキテクチャ

![アーキテクチャ](images/architecture.ja.svg)

---

## 開発者：Agent App を自動検出可能にする

`aai.json` 記述ファイルを作成し、`src/discovery/descriptors/` に提出してください。ユーザーのローカル環境が `discovery.checks` の条件を満たすと、Agent が自動的にあなたの Agent App を検出します。

```json
{
  "schemaVersion": "2.0",
  "version": "1.0.0",
  "app": {
    "name": { "default": "My App", "ja": "マイアプリ" }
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
    "summary": "ユーザーが X をしたいときに使用。"
  }
}
```

`discovery.checks` は3種類のチェックをサポート：`command`（コマンドの存在）、`file`（ファイルの存在）、`path`（ディレクトリの存在）。

サポートされるプロトコル：`mcp`、`skill`、`acp-agent`

新しい Agent App 記述ファイルの [PR を提出](../../pulls) するか、[Issue を作成](../../issues) してフィードバックをお寄せください。
