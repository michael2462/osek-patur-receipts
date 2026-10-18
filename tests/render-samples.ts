/**
 * Renders the synthetic receipts to PDFs for visual checks: npm run pdf:samples [-- <out dir>]
 * Default output: data/tmp/receipt-samples (git-ignored). Uses CHROME_PATH or the installed Chrome/Edge.
 */
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../server/config.js";
import { ChromePdfRenderer, findBrowserExecutable } from "../server/pdf/renderer.js";
import { renderReceiptPdf } from "../server/pdf/receipt-pdf.js";
import { SAMPLE_RECEIPTS } from "./fixtures/receipts.js";

const config = loadConfig();
const outDir = path.resolve(process.argv[2] ?? path.join(config.tmpDir, "receipt-samples"));
fs.mkdirSync(outDir, { recursive: true });

const exe = findBrowserExecutable(config.chromePath);
console.log(`Browser: ${exe ?? "not found"}`);
const renderer = new ChromePdfRenderer(exe);
try {
  for (const [name, doc] of Object.entries(SAMPLE_RECEIPTS)) {
    for (const variant of name === "draft" ? (["draft"] as const) : (["original", "draft"] as const)) {
      const file = path.join(outDir, `${name}${variant === "draft" && name !== "draft" ? "-draft" : ""}.pdf`);
      const t = Date.now();
      fs.writeFileSync(file, await renderReceiptPdf(renderer, { ...doc, variant }));
      console.log(`${file} (${Date.now() - t} ms)`);
    }
  }
} finally {
  await renderer.close();
}
