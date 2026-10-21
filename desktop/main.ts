/**
 * Receipt App for Windows: one Electron process that runs the existing server in-process and shows the
 * existing React UI in a window. No terminal, no dev server, no installed browser.
 *
 * Data (never in the install folder; an update or uninstall leaves it alone):
 *   %APPDATA%\Receipt App\data\         database, archive (PDFs), assets, backups — DATA_DIR
 *   %APPDATA%\Receipt App\logs\         main.log
 *   %APPDATA%\Receipt App\session\      Chromium's own state (cache, storage), kept apart from data\
 * Demo (--demo): the same layout under %APPDATA%\Receipt App Demo, fictional data, marked DEMO.
 * Tests and smoke runs: --data-root=<dir> puts everything under <dir>.
 *
 * Security:
 * - One instance per data root (Electron's single-instance lock) and one process per database
 *   (SQLite's exclusive lock, server/db/init.ts).
 * - The server listens on 127.0.0.1 on a random port and answers only requests carrying a per-launch
 *   secret cookie that only this app's session has (plus the existing Host/Origin checks).
 * - Pages: contextIsolation, sandbox, no Node; navigation limited to the app's own origin; new windows
 *   only for the app's own PDFs; every permission request denied; no webviews; a minimal preload API
 *   whose IPC handlers check the sender.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, session, shell, type IpcMainInvokeEvent, type Session } from "electron";
import { loadConfig } from "../server/config.js";
import { startServer, type RunningServer } from "../server/start.js";
import { SESSION_COOKIE } from "../server/app.js";
import { restoreFullBackup, verifyFullBackup, MANIFEST, AUTO_BACKUP_DIR } from "../server/domain/full-backup.js";
import { DomainError } from "../server/domain/errors.js";
import { ElectronPdfRenderer, PDF_SCHEME } from "./pdf-renderer.js";

const PRODUCT = "Receipt App";
const WINDOW_TITLE = "קבלות";

// ---------------------------------------------------------------------------------------------
// Where things live
// ---------------------------------------------------------------------------------------------

const argValue = (name: string) => {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
};
const demo = process.argv.includes("--demo");
const appData = app.getPath("appData");
/** The real data root: demo mode refuses to touch it under any spelling. */
const productionRoot = path.join(appData, PRODUCT);
const root = path.resolve(
  argValue("data-root") ??
    (demo ? path.join(appData, `${PRODUCT} Demo`) : app.isPackaged ? productionRoot : path.join(appData, `${PRODUCT} (development)`)),
);
const dataDir = path.join(root, "data");
const logsDir = path.join(root, "logs");

app.setPath("userData", root);
app.setPath("sessionData", path.join(root, "session"));
app.setAppLogsPath(logsDir);
app.setAppUserModelId(demo ? "local.receiptapp.desktop.demo" : "local.receiptapp.desktop");

// ---------------------------------------------------------------------------------------------
// Log file: everything the server prints, with timestamps (the app has no console)
// ---------------------------------------------------------------------------------------------

const logFile = path.join(logsDir, "main.log");
function writeLog(level: string, parts: unknown[]) {
  try {
    fs.mkdirSync(logsDir, { recursive: true });
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 2 * 1024 * 1024) {
      fs.renameSync(logFile, path.join(logsDir, "main.previous.log"));
    }
    const text = parts.map((p) => (p instanceof Error ? (p.stack ?? p.message) : typeof p === "string" ? p : JSON.stringify(p))).join(" ");
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${level} ${text}\n`);
  } catch {
    // logging must never break the app
  }
}
for (const level of ["log", "info", "warn", "error"] as const) {
  const original = console[level].bind(console);
  console[level] = (...parts: unknown[]) => {
    writeLog(level.toUpperCase(), parts);
    original(...parts);
  };
}
process.on("uncaughtException", (err) => writeLog("FATAL", [err]));
process.on("unhandledRejection", (err) => writeLog("FATAL", [err]));

// ---------------------------------------------------------------------------------------------
// Before ready
// ---------------------------------------------------------------------------------------------

protocol.registerSchemesAsPrivileged([{ scheme: PDF_SCHEME, privileges: { standard: true, secure: true } }]);
// Lock first (per data root): a second launch focuses the running window instead of opening the data again.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void main();
}

let server: RunningServer | null = null;
let mainWindow: BrowserWindow | null = null;
let appSession: Session | null = null;
let accessToken = "";
const pdf = new ElectronPdfRenderer();

const origin = () => server?.url ?? "http://127.0.0.1:0";
const isAppUrl = (url: string) => url === origin() || url.startsWith(`${origin()}/`);

async function main() {
  await app.whenReady();
  Menu.setApplicationMenu(buildMenu());
  writeLog("INFO", [`${PRODUCT} ${app.getVersion()} starting${demo ? " (DEMO)" : ""}; data: ${dataDir}`]);

  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  app.on("web-contents-created", (_e, contents) => harden(contents));

  appSession = session.fromPartition(demo ? "persist:receipt-app-demo" : "persist:receipt-app");
  appSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  appSession.setPermissionCheckHandler(() => false);
  appSession.on("will-download", (_e, item) => {
    item.setSaveDialogOptions({
      title: "שמירת קובץ",
      defaultPath: path.join(app.getPath("downloads"), item.getFilename()),
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
  });

  registerIpc();
  try {
    await startBackend();
  } catch (err) {
    showStartupError(err);
    app.exit(1);
    return;
  }
  createWindow();
}

// ---------------------------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------------------------

function assertWritable(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const probe = path.join(dir, `.write-test-${process.pid}`);
  fs.writeFileSync(probe, "ok");
  fs.unlinkSync(probe);
}

async function startBackend() {
  assertWritable(dataDir);
  accessToken = crypto.randomBytes(32).toString("hex");
  const config = {
    ...loadConfig({ DATA_DIR: dataDir, HOST: "127.0.0.1", PORT: "0", NODE_ENV: "production", APP_MODE: demo ? "demo" : "" }),
    defaultDataDir: path.join(productionRoot, "data"),
  };
  server = await startServer({
    config,
    pdf,
    webDist: path.join(import.meta.dirname, "web"),
    accessToken,
    desktop: { dataDir, version: app.getVersion() },
    autoBackup: true,
    log: (m) => writeLog("INFO", [m]),
  });
  // A session cookie (no expiry: never written to disk) that only this app's windows send.
  await appSession!.cookies.set({
    url: server.url,
    name: SESSION_COOKIE,
    value: accessToken,
    httpOnly: true,
    sameSite: "strict",
    path: "/",
  });
  writeLog("INFO", [`server on ${server.url}`]);
}

async function stopBackend() {
  const running = server;
  server = null;
  if (running) await running.close();
}

function showStartupError(err: unknown) {
  writeLog("ERROR", ["startup failed:", err]);
  const inUse = err instanceof DomainError && err.code === "database_in_use";
  dialog.showErrorBox(
    "לא ניתן לפתוח את האפליקציה",
    inUse
      ? "מסד הנתונים כבר פתוח בתהליך אחר במחשב (עותק נוסף של האפליקציה או שרת פיתוח).\nיש לסגור אותו ולפתוח את האפליקציה שוב."
      : `אירעה שגיאה בהפעלה. שום נתון לא נמחק.\n\n${err instanceof Error ? err.message : String(err)}\n\nתיקיית הנתונים: ${dataDir}\nיומן: ${logFile}`,
  );
}

// ---------------------------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------------------------

const stateFile = path.join(root, "window-state.json");
function loadBounds(): { width: number; height: number; x?: number; y?: number; maximized?: boolean } {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (typeof s.width === "number" && typeof s.height === "number") return s;
  } catch {
    // first run
  }
  return { width: 1280, height: 860, maximized: false };
}
function saveBounds(win: BrowserWindow) {
  try {
    fs.writeFileSync(stateFile, JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() }));
  } catch {
    // not important
  }
}

function createWindow() {
  const bounds = loadBounds();
  const win = new BrowserWindow({
    ...bounds,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: demo ? `${WINDOW_TITLE} · DEMO` : WINDOW_TITLE,
    backgroundColor: "#ffffff",
    autoHideMenuBar: true,
    icon: path.join(import.meta.dirname, "icon.png"),
    webPreferences: {
      session: appSession!,
      preload: path.join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  mainWindow = win;
  win.once("ready-to-show", () => {
    if (bounds.maximized) win.maximize();
    win.show();
  });
  win.on("close", () => saveBounds(win));
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });
  // The page title is "DEMO · קבלות" etc.; keep the window title in Hebrew and stable.
  win.on("page-title-updated", (e) => e.preventDefault());
  void win.loadURL(`${origin()}/`);
}

/** Applied to every web contents the app creates: main window, PDF windows, render windows. */
function harden(contents: Electron.WebContents) {
  contents.on("will-attach-webview", (e) => e.preventDefault());
  contents.on("will-navigate", (e, url) => {
    if (!isAppUrl(url) && !url.startsWith(`blob:${origin()}/`)) e.preventDefault();
  });
  contents.on("will-redirect", (e, url) => {
    if (!isAppUrl(url)) e.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    // The app's own PDFs (stored originals, cancellation documents, drafts as blob: URLs) open in a
    // plain viewer window. The draft preview first opens an empty window, then points it at the blob.
    const ownPdf =
      url === "about:blank" ||
      url.startsWith(`blob:${origin()}/`) ||
      (isAppUrl(url) && /^\/api\/(receipts\/\d+\/(pdf|cancellation\.pdf)|receipts\/template-preview\.pdf)(\?|$)/.test(new URL(url).pathname + new URL(url).search));
    if (ownPdf) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 900,
          height: 1000,
          autoHideMenuBar: true,
          title: WINDOW_TITLE,
          icon: path.join(import.meta.dirname, "icon.png"),
          webPreferences: { session: appSession!, contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: false, preload: "" },
        },
      };
    }
    if (/^mailto:/.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
}

function buildMenu() {
  // Hidden (Alt shows it): the standard editing and zoom shortcuts, and nothing that leaves the app.
  return Menu.buildFromTemplate([
    {
      label: "עריכה",
      submenu: [
        { role: "undo", label: "ביטול" },
        { role: "redo", label: "ביצוע מחדש" },
        { type: "separator" },
        { role: "cut", label: "גזירה" },
        { role: "copy", label: "העתקה" },
        { role: "paste", label: "הדבקה" },
        { role: "selectAll", label: "בחירת הכול" },
      ],
    },
    {
      label: "תצוגה",
      submenu: [
        { role: "reload", label: "רענון" },
        { type: "separator" },
        { role: "zoomIn", label: "הגדלה" },
        { role: "zoomOut", label: "הקטנה" },
        { role: "resetZoom", label: "גודל רגיל" },
        { type: "separator" },
        { role: "togglefullscreen", label: "מסך מלא" },
        ...(app.isPackaged ? [] : [{ role: "toggleDevTools" as const, label: "כלי פיתוח" }]),
      ],
    },
    {
      label: "נתונים",
      submenu: [
        { label: "פתיחת תיקיית הנתונים", click: () => void shell.openPath(dataDir) },
        { label: "פתיחת היומן", click: () => void shell.openPath(logFile) },
      ],
    },
  ]);
}

// ---------------------------------------------------------------------------------------------
// IPC: a few desktop-only actions for the Data & backup page
// ---------------------------------------------------------------------------------------------

function fromApp(e: IpcMainInvokeEvent): boolean {
  return e.sender === mainWindow?.webContents && isAppUrl(e.senderFrame?.url ?? "");
}

function registerIpc() {
  ipcMain.handle("desktop:choose-backup-folder", async (e) => {
    if (!fromApp(e) || !mainWindow) return null;
    const r = await dialog.showOpenDialog(mainWindow, {
      title: "בחירת תיקייה לגיבוי",
      buttonLabel: "גיבוי לתיקייה הזאת",
      properties: ["openDirectory", "createDirectory"],
    });
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });

  ipcMain.handle("desktop:open-data-folder", async (e) => {
    if (!fromApp(e)) return;
    await shell.openPath(dataDir);
  });

  // Only folders the app knows: inside the data root, or a backup folder (it has our manifest).
  ipcMain.handle("desktop:show-folder", async (e, target: unknown) => {
    if (!fromApp(e) || typeof target !== "string" || !path.isAbsolute(target)) return;
    const resolved = path.resolve(target);
    const inside = resolved === root || resolved.startsWith(root + path.sep);
    if (!inside && !fs.existsSync(path.join(resolved, MANIFEST))) return;
    await shell.openPath(resolved);
  });

  ipcMain.handle("desktop:restore-backup", async (e, chosen: unknown) => {
    if (!fromApp(e) || !mainWindow) return { restored: false, message: "" };
    return restoreFlow(typeof chosen === "string" ? chosen : null);
  });
}

/**
 * Replaces the data with a full backup, with the user's explicit confirmation. Nothing is deleted: the
 * current data folder is renamed aside, the backup is verified before and after copying, and if
 * anything fails the original folder is put back.
 */
async function restoreFlow(chosen: string | null): Promise<{ restored: boolean; message: string }> {
  const win = mainWindow!;
  let dir = chosen;
  if (!dir) {
    const r = await dialog.showOpenDialog(win, {
      title: "בחירת תיקיית גיבוי לשחזור",
      defaultPath: path.join(dataDir, "backups", AUTO_BACKUP_DIR),
      buttonLabel: "שחזור מהגיבוי הזה",
      properties: ["openDirectory"],
    });
    if (r.canceled || !r.filePaths[0]) return { restored: false, message: "" };
    dir = r.filePaths[0];
  }
  const check = verifyFullBackup(dir);
  if (!check.ok || !check.receipts) {
    return { restored: false, message: `הגיבוי לא עבר בדיקה ולא שוחזר. ${check.problems.slice(0, 5).join(" ")}` };
  }
  const live = (await (await fetchApi("/api/backups")).json()) as { live: { receiptCount: number; highestNumber: number | null } };
  const fewer = check.receipts.count < live.live.receiptCount;
  const created = check.createdAt ? new Date(check.createdAt).toLocaleString("he-IL", { timeZone: "Asia/Jerusalem" }) : "לא ידוע";
  const answer = await dialog.showMessageBox(win, {
    type: fewer ? "warning" : "question",
    title: "שחזור מגיבוי",
    message: "להחליף את הנתונים הנוכחיים בגיבוי?",
    detail:
      `גיבוי מתאריך ${created}: ${check.receipts.count} קבלות (עד מספר ${check.receipts.highestNumber ?? "—"}).\n` +
      `כרגע: ${live.live.receiptCount} קבלות (עד מספר ${live.live.highestNumber ?? "—"}).\n\n` +
      (fewer
        ? "שימו לב: בגיבוי יש פחות קבלות מאשר עכשיו. קבלות שהופקו אחרי הגיבוי לא יופיעו באפליקציה אחרי השחזור.\n\n"
        : "") +
      "התיקייה הנוכחית לא תימחק: היא תישמר בשם חדש לצד תיקיית הנתונים. האפליקציה תופעל מחדש.",
    buttons: ["ביטול", "שחזור"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (answer.response !== 1) return { restored: false, message: "" };

  await stopBackend();
  let message: string;
  let restored = false;
  try {
    const { previous } = restoreFullBackup(dir, dataDir);
    restored = true;
    message = `הנתונים שוחזרו מהגיבוי. התיקייה הקודמת נשמרה בשם: ${previous ?? "—"}`;
    writeLog("INFO", [`restored from ${dir}; previous data kept at ${previous}`]);
  } catch (err) {
    writeLog("ERROR", ["restore failed:", err]);
    message = `השחזור נכשל, והנתונים הקודמים נשארו במקומם. ${err instanceof Error ? err.message : String(err)}`;
  }
  try {
    await startBackend();
  } catch (err) {
    showStartupError(err);
    app.exit(1);
    return { restored, message };
  }
  // The page is reloaded on the new backend, so the outcome is reported here rather than to it.
  await win.loadURL(`${origin()}/backup`).catch(() => undefined);
  await dialog.showMessageBox(win, {
    type: restored ? "info" : "error",
    title: "שחזור מגיבוי",
    message: restored ? "השחזור הושלם" : "השחזור נכשל",
    detail: message,
    buttons: ["אישור"],
    noLink: true,
  });
  return { restored, message };
}

function fetchApi(pathname: string) {
  return fetch(`${origin()}${pathname}`, { headers: { cookie: `${SESSION_COOKIE}=${accessToken}` } });
}

// ---------------------------------------------------------------------------------------------
// Quit: stop accepting requests, let a running issue/backup finish, close the database
// ---------------------------------------------------------------------------------------------

let stopped = false;
app.on("window-all-closed", () => app.quit());
app.on("before-quit", (e) => {
  if (stopped) return;
  e.preventDefault();
  if (!server) {
    stopped = true;
    app.quit();
    return;
  }
  void stopBackend()
    .catch((err) => writeLog("ERROR", ["shutdown:", err]))
    .finally(() => {
      writeLog("INFO", ["stopped"]);
      stopped = true;
      app.quit();
    });
});
