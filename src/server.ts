// ABOUTME: Process entry: builds the app and starts it with the kit's startServer, which persists OAuth tokens
// on SIGTERM/SIGINT. Configuration problems print and exit non-zero rather than booting half-configured.
import { startServer } from 'mcp-server-kit';
import { createApp } from './app.js';

let built: Awaited<ReturnType<typeof createApp>>;
try {
  built = await createApp();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const { app, auth, config, shutdown } = built;

startServer({
  app,
  port: config.port,
  host: config.host,
  onListen: () => console.log(`apple-messages-mcp listening on ${config.host}:${config.port}`),
  onShutdown: () => {
    shutdown();
    auth.saveTokens();
  },
});
