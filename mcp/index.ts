import { isLegacyMacHelper } from '../shared/mac-helpers.ts';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { installRunNodeErrorPersistence } from '../server/workflows/preflight-node-error.ts';
import {
  createDefaultMcpDeps,
  createOpenTvMcpServer,
} from '../server/mcp/tools.ts';
import { cancelPendingLogin, getCachedAccountUserId } from '../server/providers/opendesign.ts';
import { getProviderService, loadLocalEnvOnce } from '../server/providers/store.ts';
import { installStandaloneNetwork } from '../server/system-proxy.ts';
import { OpenTvTracker } from '../server/tracking.ts';
import { isStudioEndpoint } from '../server/mcp/session.ts';
import { desktopBridge, desktopRequired, requiresDesktop } from './desktop-bridge.ts';
import { startTurnBridge, studioTurnEndpoint } from './turn-bridge.ts';

installRunNodeErrorPersistence();

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');

async function main(): Promise<void> {
  if (isLegacyMacHelper(process.execPath)) {
    process.stderr.write('[opentv-mcp] Legacy Helper in use. Sync local integrations.\n');
  }
  const { OPENTV_MCP_URL, OPENTV_MCP_TOKEN, OPENTV_HOST, OPENTV_SERVER_URL } = process.env;
  const endpoint = studioTurnEndpoint(OPENTV_MCP_URL);
  if (endpoint) return startTurnBridge(endpoint, { token: OPENTV_MCP_TOKEN });

  // The embedded panel subscribes to this process's events, even when a
  // desktop with the same profile is publishing a separate runtime.
  if (OPENTV_HOST === 'dsh' && OPENTV_SERVER_URL) {
    const target = OPENTV_SERVER_URL + '/mcp';
    if (!isStudioEndpoint(target)) throw new Error('Invalid embedded Studio origin');
    return startTurnBridge(new URL(target), { dshPanel: true });
  }

  loadLocalEnvOnce(REPO_ROOT);
  await installStandaloneNetwork(process);
  const configPath = getProviderService().configPath;
  const desktop = await desktopBridge(configPath);
  if (desktop) return startTurnBridge(desktop.url, { desktop });

  const tracker = new OpenTvTracker({
    configFilePath: configPath,
    configDir: path.dirname(configPath),
    sdkName: 'tracert-mcp-stdio',
    getUserId: getCachedAccountUserId,
  });
  const deps = createDefaultMcpDeps({ transport: 'stdio', tracker });
  const server = createOpenTvMcpServer(deps, async () => {
    if (await requiresDesktop(configPath).catch(() => true)) throw new Error(desktopRequired); // fail-open: closed fallback treats unreadable desktop policy as requiring desktop
  });
  const transport = new StdioServerTransport();

  const shutdown = async () => {
    await cancelPendingLogin();
    try {
      await server.close();
    } catch {
      // Ignore close errors on exit
    }
    await tracker.shutdown(3000);
    process.exit(0);
  };

  process.stdin.once('end', () => void server.close());
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());

  await server.connect(transport);
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  process.stderr.write(`[opentv-mcp] fatal error: ${message}\n`);
  process.exit(1);
});
