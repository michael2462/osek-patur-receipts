/**
 * Electron main script for tests/desktop/electron-pdf.test.ts: renders the test fixtures with the
 * desktop app's own renderer (ElectronPdfRenderer) and writes them to the folder given as argument.
 * Bundled by the test with esbuild and run with the Electron binary; never part of the app.
 */
import fs from "node:fs";
import path from "node:path";
import { app, protocol } from "electron";
import { ElectronPdfRenderer, PDF_SCHEME } from "../../desktop/pdf-renderer.js";
import { renderReceiptPdf } from "../../server/pdf/receipt-pdf.js";
import { RENDER_FIXTURES } from "./render-fixtures.js";

const outDir = process.argv[process.argv.length - 1]!;

protocol.registerSchemesAsPrivileged([{ scheme: PDF_SCHEME, privileges: { standard: true, secure: true } }]);
// Each render's hidden window is destroyed afterwards; in the app the main window stays open meanwhile,
// here nothing else is open, and Electron would quit when the last window closes.
app.on("window-all-closed", () => {});

app.whenReady().then(async () => {
  const renderer = new ElectronPdfRenderer();
  try {
    for (const [name, doc] of Object.entries(RENDER_FIXTURES)) {
      fs.writeFileSync(path.join(outDir, `${name}.pdf`), await renderReceiptPdf(renderer, doc, new Date("2026-10-14T09:30:00Z")));
    }
    await renderer.close();
    app.exit(0);
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
