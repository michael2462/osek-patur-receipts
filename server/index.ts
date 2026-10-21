import path from "node:path";
import { loadConfig } from "./config.js";
import { startServer } from "./start.js";

const config = loadConfig();

let server;
try {
  server = await startServer({
    config,
    // In production the server also serves the built UI; in development Vite does (with /api proxied here).
    webDist: config.production ? path.join(config.projectRoot, "web", "dist") : null,
  });
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

const shutdown = async () => {
  await server.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

console.log(`Receipt app API on ${server.url} (data: ${config.dataDir})`);
