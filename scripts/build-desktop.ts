/**
 * Builds the Windows desktop app.
 *
 *   npm run desktop:build     stage + installer (release/)
 *   npm run desktop:stage     stage only (build/desktop/app), for `npm run desktop:dev` and tests
 *
 * Staging puts exactly what the app needs into build/desktop/app, and nothing else:
 *   main.mjs, preload.cjs      the Electron main process (with the whole server bundled) and preload
 *   web/                       the built UI (vite)
 *   migrations/                the schema migrations (read next to main.mjs)
 *   node_modules/              better-sqlite3 (native, N-API prebuild) and the Heebo files the PDFs embed
 *   icon.png, package.json
 * So the installer can never contain the receipt examples, data/, databases, research documents or
 * secrets: they are simply not copied. The check at the end refuses to continue if any such file shows up.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stage = path.join(root, "build", "desktop", "app");
const stageOnly = process.argv.includes("--stage-only");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version: string; devDependencies: Record<string, string> };

const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv = {}) => {
  console.log(`> ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { cwd: root, stdio: "inherit", shell: process.platform === "win32", env: { ...process.env, ...env } });
};
const copy = (from: string, to: string) => {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
};

// 1. A clean stage.
try {
  fs.rmSync(path.join(root, "build", "desktop"), { recursive: true, force: true });
} catch (err) {
  if ((err as NodeJS.ErrnoException).code !== "EPERM" && (err as NodeJS.ErrnoException).code !== "EBUSY") throw err;
  console.error("build/desktop is in use: close the app started with `npm run desktop:dev` and try again.");
  process.exit(1);
}
fs.mkdirSync(stage, { recursive: true });

// 2. The UI.
run("npx", ["vite", "build"]);
fs.cpSync(path.join(root, "web", "dist"), path.join(stage, "web"), { recursive: true });

// 3. Main process (server included) and preload.
const common = { bundle: true, platform: "node" as const, target: "node24", sourcemap: false, legalComments: "none" as const, logLevel: "warning" as const };
await build({
  ...common,
  entryPoints: [path.join(root, "desktop", "main.ts")],
  outfile: path.join(stage, "main.mjs"),
  format: "esm",
  // Native and runtime-provided modules stay outside the bundle; puppeteer-core is only ever loaded
  // by the Chrome renderer, which the desktop app doesn't use.
  external: ["electron", "better-sqlite3", "puppeteer-core"],
  // CommonJS dependencies inside an ESM bundle need a real require for Node built-ins.
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
});
await build({
  ...common,
  entryPoints: [path.join(root, "desktop", "preload.cts")],
  outfile: path.join(stage, "preload.cjs"),
  format: "cjs",
  external: ["electron"],
});

// 4. Files read at runtime next to main.mjs.
for (const f of fs.readdirSync(path.join(root, "server", "db", "migrations"))) {
  if (/^\d{3}_.+\.sql$/.test(f)) copy(path.join(root, "server", "db", "migrations", f), path.join(stage, "migrations", f));
}
copy(path.join(root, "desktop", "resources", "icon.png"), path.join(stage, "icon.png"));

// 5. node_modules: only what runs.
const nm = (p: string) => path.join(root, "node_modules", p);
const sm = (p: string) => path.join(stage, "node_modules", p);
for (const f of ["LICENSE", "README.md"]) if (fs.existsSync(nm(`better-sqlite3/${f}`))) copy(nm(`better-sqlite3/${f}`), sm(`better-sqlite3/${f}`));
// Its manifest without the build-time dependency (node-addon-api), which the prebuilt binary doesn't need.
const bsqlManifest = JSON.parse(fs.readFileSync(nm("better-sqlite3/package.json"), "utf8")) as Record<string, unknown>;
delete bsqlManifest.dependencies;
delete bsqlManifest.devDependencies;
delete bsqlManifest.scripts;
fs.writeFileSync(sm("better-sqlite3/package.json"), JSON.stringify(bsqlManifest, null, 2));
fs.cpSync(nm("better-sqlite3/lib"), sm("better-sqlite3/lib"), { recursive: true });
copy(nm("better-sqlite3/prebuilds/win32-x64.node"), sm("better-sqlite3/prebuilds/win32-x64.node"));
for (const f of ["package.json", "LICENSE", "400.css", "700.css"]) copy(nm(`@fontsource/heebo/${f}`), sm(`@fontsource/heebo/${f}`));
for (const subset of ["hebrew", "latin", "latin-ext"]) {
  for (const w of [400, 700]) {
    const f = `files/heebo-${subset}-${w}-normal.woff2`;
    copy(nm(`@fontsource/heebo/${f}`), sm(`@fontsource/heebo/${f}`));
  }
}
const versionOf = (name: string) => (JSON.parse(fs.readFileSync(nm(`${name}/package.json`), "utf8")) as { version: string }).version;

fs.writeFileSync(
  path.join(stage, "package.json"),
  JSON.stringify(
    {
      name: "receipt-app",
      productName: "Receipt App",
      version: pkg.version,
      description: "Receipts, customers and work hours for an Israeli Osek Patur. Local-only.",
      author: "Receipt App",
      license: "UNLICENSED",
      private: true,
      type: "module",
      main: "main.mjs",
      // electron-builder packages exactly the node_modules listed here.
      dependencies: { "better-sqlite3": versionOf("better-sqlite3"), "@fontsource/heebo": versionOf("@fontsource/heebo") },
    },
    null,
    2,
  ),
);

// 6. Nothing personal or development-only may be in the stage.
const forbidden = [/\.pdf$/i, /\.db$/i, /\.db-(wal|shm)$/i, /\.sqlite3?$/i, /(^|\/)\.env/, /\.(pem|key)$/i, /receipt-(analysis|template-spec|data-model)\.md$/, /receipt-field-matrix\.csv$/, /receipt-search-report/];
const all = fs.readdirSync(stage, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(stage, path.join(e.parentPath, e.name)).split(path.sep).join("/"));
const bad = all.filter((f) => forbidden.some((re) => re.test(f)));
if (bad.length) throw new Error(`refusing to package: ${bad.join(", ")}`);
const size = all.reduce((s, f) => s + fs.statSync(path.join(stage, f)).size, 0);
console.log(`staged ${all.length} files, ${(size / 1024 / 1024).toFixed(1)} MB → ${stage}`);
if (stageOnly) process.exit(0);

// 7. Installer.
run("npx", ["electron-builder", "--win", "nsis", "--x64", "--config", "electron-builder.config.cjs", "--publish", "never"], {
  ELECTRON_RUN_AS_NODE: "",
});
