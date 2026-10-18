import fs from "node:fs";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import { loadConfig } from "./config.js";
import { initDatabase } from "./db/init.js";
import { buildApp } from "./app.js";
import { LocalFileStore } from "./storage/file-store.js";
import { ChromePdfRenderer, findBrowserExecutable } from "./pdf/renderer.js";

const config = loadConfig();
const { db, applied, backup } = initDatabase(config);
if (applied.length) console.log(`Applied migrations: ${applied.join(", ")}`);
if (backup) console.log(`Daily backup: ${backup}`);

const browser = findBrowserExecutable(config.chromePath);
console.log(browser ? `PDF rendering: ${browser}` : "PDF rendering unavailable: Chrome/Edge not found (set CHROME_PATH).");

const app = buildApp({ db, files: new LocalFileStore(config.dataDir), pdf: new ChromePdfRenderer(browser) });

// In production the server also serves the built UI; in development Vite does (with /api proxied here).
const webDist = path.join(config.projectRoot, "web", "dist");
if (config.production && fs.existsSync(webDist)) {
  await app.register(fastifyStatic, { root: webDist });
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith("/api/")) return reply.code(404).send({ error: "not_found" });
    return reply.sendFile("index.html");
  });
}

const shutdown = async () => {
  await app.close();
  db.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ host: config.host, port: config.port });
console.log(`Receipt app API on http://${config.host}:${config.port} (data: ${config.dataDir})`);
