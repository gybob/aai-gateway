# 2.3.0 implementation and verification plan

1. Store a registry per worker in SQLite, scoped to each ACP app. Persist session ID, cwd, timestamps, recovery capability and review mode. Exclude credentials, transcript and external MCP server definitions.
2. Add list, status, explicit resume and forget operations. Reopen registered sessions before accepting new work. Prefer resume over load, ignore historical replay, serialize concurrent opens, reapply approval mode and reject unknown or unavailable sessions without creating a task. Never replay interrupted turns.
3. Track message boundaries separately from the complete stream. Add full, final and none output modes to start, resume, wait and result, including archived and native MCP task reads. Preserve the legacy default and explain missing boundaries.
4. Exercise isolated workers across restarts, concurrent calls, unsupported adapters, missing histories, review policies, duplicate messages, streaming, fallback, cancellation, and repeated reads. Check installed adapters with isolated test sessions where possible.
5. Document client calls, version migration and constraints in agent guidance, architecture and four READMEs. Run typecheck, unit, integration and package checks before release.

## Verification

- TypeScript and 39 unit tests passed. ESLint reported 39 warnings and zero errors.
- All 12 integration tests passed against the installed 2.3.0 tarball, including isolated worker restarts, concurrent recovery, load-only adapters, forgotten sessions and native result selection.
- A live Codex test recovered the original conversation after an isolated worker restart, returned a random marker from the first turn without including it in the second prompt, and retained parent review. The first final result matched the file contents and excluded the progress message.
- ACP v1 initialization advertised resume and load for Codex ACP 2.16.1, Claude Agent ACP 0.118.1 and OpenCode 1.17.13. Only Codex was tested for live cross-process conversation continuity.
- Existing registrations cannot be imported from pre-2.3 task snapshots. Session-specific external MCP server definitions are intentionally excluded from recovery.
