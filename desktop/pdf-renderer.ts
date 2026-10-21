/**
 * Receipt PDFs from Electron's own Chromium, so the desktop app needs no installed browser and always
 * prints with the Chromium version it was tested with.
 *
 * Same contract and settings as ChromePdfRenderer (server/pdf/renderer.ts): A4 page box, the template's
 * margins, the footer template (page numbers, draft watermark), tagged PDF, and a refusal to print if any
 * bundled font failed to load. Each render gets a hidden, sandboxed window in a private in-memory
 * session that can load nothing but the receipt HTML itself (served from memory by a custom protocol, so
 * the receipt never touches the disk) and data: URLs (the embedded fonts and images).
 */
import crypto from "node:crypto";
import { BrowserWindow, session, type Session } from "electron";
import type { PdfRenderer } from "../server/pdf/renderer.js";
import { PAGE } from "../server/pdf/receipt-template.js";

/** Must be registered as privileged before the app is ready (protocol.registerSchemesAsPrivileged). */
export const PDF_SCHEME = "receipt-render";

const RENDER_TIMEOUT_MS = 30_000;
const MM_PER_INCH = 25.4;
const mm = (value: string) => {
  const m = /^([\d.]+)mm$/.exec(value);
  if (!m) throw new Error(`page size must be in mm: ${value}`);
  return Number(m[1]) / MM_PER_INCH;
};
/** The template is laid out in pt (1 in = 72 pt); Electron takes inches. */
const inches = (pt: number) => pt / 72;

export class ElectronPdfRenderer implements PdfRenderer {
  private ses: Session | null = null;
  private readonly pages = new Map<string, string>();
  private readonly windows = new Set<BrowserWindow>();

  private session(): Session {
    if (this.ses) return this.ses;
    const ses = session.fromPartition(`receipt-pdf-${crypto.randomUUID()}`, { cache: false });
    ses.protocol.handle(PDF_SCHEME, (req) => {
      const id = new URL(req.url).hostname;
      const html = this.pages.get(id);
      if (html === undefined) return new Response("not found", { status: 404 });
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    });
    // Offline: the page, and data: URLs inside it. Nothing else, ever.
    ses.webRequest.onBeforeRequest((details, callback) => {
      const ok = details.url.startsWith("data:") || details.url.startsWith(`${PDF_SCHEME}://`);
      callback({ cancel: !ok });
    });
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    this.ses = ses;
    return ses;
  }

  async render(html: string, footerHtml: string): Promise<Buffer> {
    const id = crypto.randomUUID().replace(/-/g, "");
    this.pages.set(id, html);
    const win = new BrowserWindow({
      show: false,
      width: 800,
      height: 1130,
      webPreferences: {
        session: this.session(),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: true, // only for the font check below; the template itself has no scripts
        spellcheck: false,
        devTools: false,
      },
    });
    this.windows.add(win);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("PDF rendering timed out")), RENDER_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.print(win, id, footerHtml), timeout]);
    } finally {
      clearTimeout(timer);
      this.pages.delete(id);
      this.windows.delete(win);
      if (!win.isDestroyed()) win.destroy();
    }
  }

  private async print(win: BrowserWindow, id: string, footerHtml: string): Promise<Buffer> {
    await win.loadURL(`${PDF_SCHEME}://${id}/`);
    // Load every bundled face and refuse to print if any failed: a receipt must never fall back to a
    // system font.
    const fonts = (await win.webContents.executeJavaScript(
      `(async () => {
        const faces = [...document.fonts];
        await Promise.allSettled(faces.map((f) => f.load()));
        return faces.map((f) => f.family + " " + f.weight + " " + f.status);
      })()`,
    )) as string[];
    const failed = fonts.filter((f) => !f.endsWith(" loaded"));
    if (fonts.length === 0 || failed.length) throw new Error(`PDF fonts failed to load: ${failed.join(", ") || "none"}`);

    const pdf = await win.webContents.printToPDF({
      pageSize: { width: mm(PAGE.width), height: mm(PAGE.height) },
      margins: {
        top: inches(PAGE.marginTop),
        bottom: inches(PAGE.marginBottom),
        left: inches(PAGE.marginSide),
        right: inches(PAGE.marginSide),
      },
      landscape: false,
      scale: 1,
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: "<span></span>",
      footerTemplate: footerHtml,
      preferCSSPageSize: false,
      generateTaggedPDF: true,
      generateDocumentOutline: false,
    });
    return Buffer.from(pdf);
  }

  async close(): Promise<void> {
    for (const win of this.windows) if (!win.isDestroyed()) win.destroy();
    this.windows.clear();
    this.pages.clear();
  }
}
