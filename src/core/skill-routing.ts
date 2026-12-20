// Keep the imported source byte-for-byte intact. Resolve routes at use time:
// the same skill can be shared by hosts with different MCP installations.
export const skillRouting = [
  'MCP tools in this skill may have different names in this session. Resolve each dependency separately.',
  'For a directly installed MCP server, use the native tool name and schema exposed by your host.',
  'For a gateway installation, inspect app:<actual-app-id> and call aai:exec with {"app":"<actual-app-id>","tool":"<listed-tool-name>","args":{}} using its listed parameters. The skill ID need not be the MCP app ID.',
  'Both routes can coexist. Follow the user’s installation preference, verify the target account, and use one route per action. Do not guess renamed tools or retry a side effect on the other route. If the target is missing or ambiguous, ask the user.',
].join(' ');
