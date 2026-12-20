# Async tasks and skill routing — development plan

Baseline is GitHub main 5cca99b plus the uncommitted Codex adapter, error propagation and approval work. Preserve the existing stdio entry point and legacy callers. Do not edit host agent configuration.

## Implementation and acceptance checklist

- [x] Use MCP working, input_required, completed, failed and cancelled as the canonical lifecycle. Keep state, turnId, done and message as compatible response fields. Track queue phase, timestamps and cancellation separately.
- [x] Preserve turn/start, poll, cancel and respondPermission. Add non-consuming status, result, list, bounded wait and cursor replay. Test simultaneous readers, missed wakeups, output limits, expiration and app isolation.
- [x] Centralize sequenced task events. Notify on approval, success, failure and cancellation. Coalesce progress. Negotiate delivery, preserve polling and keep raw command output out of webhook and channel hints. Test opt-in Claude Channels and configured webhook delivery with retries.
- [x] Check SDK v2 and MCP 2026-07-28 negotiation. Support native task handles, get/update/cancel, task subscriptions and input requests for capable clients. Keep legacy tools working. Exercise both protocol generations on the wire.
- [x] Provide opt-in independent execution with private local storage and reconnect. Test leaving and rejoining a running job, finished result recovery, restart interruption, retention and cancellation. Never replay commands on restart.
- [x] Keep per-session Codex auto and parent review, adapter upgrade and downstream error details. Exercise parallel agents through shared ACP logic and retain per-session serialization.
- [x] Keep imported skill files intact. Provide runtime guidance for direct MCP, gateway MCP and mixed installations. Verify import, repeated reads, source integrity and avoidance of duplicate tool calls.
- [x] Synchronize English, Chinese, Japanese and Korean README instructions and architecture SVGs. Document opt-ins, privacy boundaries, compatibility, limits and recovery.
- [x] Run typecheck, tests, lint, build, packaged stdio smoke tests and release checks. Review the diff and synchronize development version metadata.
- [x] Publish 2.0.0 to npm under the latest tag and verify the registry tarball and the unpinned npx command.

## Verification log

- TypeScript and Vite build passed. Vitest passed 31 tests. ESLint reported 39 warnings and no errors.
- All six offline integration groups passed against both the built CLI and an independently installed development tarball. Run `npm run test:integration` to repeat with fixture ACP agents and a loopback webhook.
- The 2026-07-28 client verified extension negotiation, capability errors, subscriptions, permission forms, get/update/cancel and a simulated channel listener. The legacy client verified concurrent reads, cross-app rejection, polling, idle waits, replay and permission expiry. A worker was detached, killed and restarted to verify recovery.
- Live Codex returned the expected reply through both MCP generations. Claude and OpenCode passed direct ACP initialization and session creation. Claude Code itself was not used as a channel listener or autonomous reviewer. External webhook services were not contacted.
- A sample skill was imported and read repeatedly. The managed copy matched the original. The guidance covers direct, gateway and mixed tool installations. Choosing the route remains the host agent's decision.
- Chromium rendered all four localized SVGs at 1280 by 508. Text bounds were checked against their containers.
- SDK v2 raises the gateway runtime minimum to Node 20. The optional Unix worker uses Node 22.13+ with built-in SQLite. Worker profiles are owner-only local trust domains. Notifications are best effort. Partial checkpoints can be recovered after a crash, but in-flight commands are never relaunched.

## Stable release verification

- The npm `latest` tarball matched the uploaded 2.0.0 archive byte for byte. All six integration tests passed against a separate npm installation, including the downstream error data check.
- Outside the checkout, `npx -y aai-gateway` reported 2.0.0. The Codex guide exposed `turn/wait`, `turn/result`, `background` and `approvalPolicy`. A live Codex turn completed with `end_turn` and returned the requested text through both wait and result.
- A live sandbox command ran for 65 seconds under the auto approval policy. Repeated 30-second waits kept the same task ID until completion. The returned timestamps differed by exactly 65 seconds.
