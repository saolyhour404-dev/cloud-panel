import { assertConfig, loadConfig } from './config.js';
import { createAgentServer } from './server.js';

async function main() {
  const config = loadConfig();
  assertConfig(config);
  const { server } = createAgentServer({ config });
  server.listen(config.port, config.host, () => {
    console.log(`[agent] ${config.nodeName} listening on http://${config.host}:${config.port}`);
  });
  const shutdown = (signal: string) => {
    console.log(`[agent] received ${signal}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((error) => {
  console.error('[agent] fatal startup error:', error instanceof Error ? error.message : error);
  process.exit(1);
});
