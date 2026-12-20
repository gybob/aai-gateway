#!/usr/bin/env node

import { createGatewayServer } from './mcp/server.js';
import { logger } from './utils/logger.js';
import { AAI_GATEWAY_VERSION } from './version.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes('--version')) {
    console.log(AAI_GATEWAY_VERSION);
    return;
  }

  if (args.includes('--help') || args.includes('-h')) {
    console.log(`
AAI Gateway v${AAI_GATEWAY_VERSION}

Usage:
  aai-gateway            Start the MCP server (stdio)
  aai-gateway --daemon NAME  Run a persistent Unix worker (Node 22.13+)
  aai-gateway --connect [NAME]   Isolate by MCP client name or explicitly share NAME
  aai-gateway service list   List running local workers and connections
  aai-gateway service start|status|stop|restart|upgrade [NAME]   Default profile work
  aai-gateway service install|uninstall [NAME] [--dry-run]   Login startup
  aai-gateway service logs NAME [taskId=ID] [watchId=ID] [sessionId=ID] [client=NAME] [connectionId=ID]
  aai-gateway --attach NAME  Connect stdio to that worker
  aai-gateway --version  Show version
  aai-gateway --help     Show help
`);
    return;
  }

  if (args[0] === '--connect') {
    if (args.length > 2) throw Error('Expected --connect [NAME]');
    const { relay } = await import('./mcp/relay.js');
    return relay(args[1]);
  }
  if (args[0] === 'service') {
    const { manage } = await import('./mcp/service.js');
    return manage(args.slice(1));
  }
  if (args[0] === '--daemon' || args[0] === '--attach') {
    const { daemon } = await import('./mcp/daemon.js');
    await daemon(args[1] ?? '', args[0] === '--attach');
    return;
  }
  const server = await createGatewayServer();
  await server.start();
}

main().catch((err) => {
  process.stderr.write(err.message + '\n');
  logger.fatal({ err }, 'Fatal error');
  process.exit(1);
});
