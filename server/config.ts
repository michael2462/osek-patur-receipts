import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface AppConfig {
  projectRoot: string;
  dataDir: string;
  dbPath: string;
  archiveDir: string;
  assetsDir: string;
  backupsDir: string;
  tmpDir: string;
  host: string;
  port: number;
  chromePath: string | undefined;
  production: boolean;
  /** APP_MODE=demo: fictional data in a separate data directory, marked DEMO in the UI. */
  demo: boolean;
  /** The real data directory (DATA_DIR unset), so demo mode can refuse to touch it. */
  defaultDataDir: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const dataDir = path.resolve(env.DATA_DIR ?? path.join(projectRoot, "data"));
  return {
    projectRoot,
    dataDir,
    dbPath: path.join(dataDir, "app.db"),
    archiveDir: path.join(dataDir, "archive"),
    assetsDir: path.join(dataDir, "assets"),
    backupsDir: path.join(dataDir, "backups"),
    tmpDir: path.join(dataDir, "tmp"),
    // Local-first: bind to loopback only. There is no authentication yet.
    host: env.HOST ?? "127.0.0.1",
    port: Number(env.PORT ?? 4317),
    chromePath: env.CHROME_PATH || undefined,
    production: env.NODE_ENV === "production",
    demo: env.APP_MODE === "demo",
    defaultDataDir: path.join(projectRoot, "data"),
  };
}
