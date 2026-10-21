/**
 * Runs Electron on the staged app (npm run desktop:dev). Strips ELECTRON_RUN_AS_NODE, which editors such
 * as VS Code set in their terminals and which would make Electron behave as plain Node.
 *   node scripts/electron.mjs [build/desktop/app] [--demo] [--data-root=<dir>]
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const electron = createRequire(import.meta.url)("electron");
const args = process.argv.slice(2);
if (!args.some((a) => !a.startsWith("--"))) args.unshift("build/desktop/app");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, args, { stdio: "inherit", env });
child.on("exit", (code) => process.exit(code ?? 0));
