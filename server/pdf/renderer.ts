import fs from "node:fs";
import path from "node:path";
import type { Browser } from "puppeteer-core";
import { DomainError } from "../domain/errors.js";
import { PAGE } from "./receipt-template.js";

/** HTML → PDF. One interface so tests (and a future cloud renderer) can swap the implementation. */
export interface PdfRenderer {
  render(html: string, footerHtml: string): Promise<Buffer>;
  close(): Promise<void>;
}

/** Chrome first, then Edge (always present on Windows). CHROME_PATH overrides both. */
export function findBrowserExecutable(explicit?: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (explicit) return fs.existsSync(explicit) ? explicit : null;
  const candidates: string[] = [];
  if (process.platform === "win32") {
    for (const base of [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA]) {
      if (base) candidates.push(path.join(base, "Google", "Chrome", "Application", "chrome.exe"));
    }
    for (const base of [env["PROGRAMFILES(X86)"], env.PROGRAMFILES]) {
      if (base) candidates.push(path.join(base, "Microsoft", "Edge", "Application", "msedge.exe"));
    }
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
    );
  }
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

const RENDER_TIMEOUT_MS = 30_000;

/** Puppeteer takes px/in/cm/mm; the template is laid out in pt (1 in = 72 pt). */
const inches = (pt: number) => `${pt / 72}in`;

/**
 * Drives the locally installed Chrome/Edge. The browser starts on first use and is reused; if it
 * crashes or is closed, the next render starts a new one. Pages are offline: only data: URLs load.
 */
export class ChromePdfRenderer implements PdfRenderer {
  private browser: Promise<Browser> | null = null;

  constructor(private readonly executablePath: string | null) {}

  private getBrowser(): Promise<Browser> {
    const executablePath = this.executablePath;
    if (!executablePath) {
      throw new DomainError(
        "pdf_unavailable",
        "לא נמצא דפדפן Chrome או Edge במחשב, ולכן אי אפשר ליצור PDF. אפשר להגדיר את הנתיב במשתנה CHROME_PATH.",
        503,
      );
    }
    if (!this.browser) {
      // Loaded on first use: the desktop app renders with Electron's own Chromium and never needs it.
      const launching = import("puppeteer-core").then(({ default: puppeteer }) =>
        puppeteer.launch({
          executablePath,
          headless: true,
          args: ["--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync"],
        }),
      );
      this.browser = launching;
      launching
        .then((b) => b.once("disconnected", () => this.browser === launching && (this.browser = null)))
        .catch(() => this.browser === launching && (this.browser = null));
    }
    return this.browser;
  }

  async render(html: string, footerHtml: string): Promise<Buffer> {
    const browser = await this.getBrowser();
    const page = await browser.newPage();
    try {
      await page.setRequestInterception(true);
      page.on("request", (req) => {
        if (req.url().startsWith("data:")) void req.continue();
        else void req.abort();
      });
      await page.setContent(html, { waitUntil: "load", timeout: RENDER_TIMEOUT_MS });
      // Load every bundled face and refuse to print if any failed: a receipt must never fall back to
      // a system font.
      const fonts = await page.evaluate(async () => {
        const faces = [...document.fonts];
        await Promise.allSettled(faces.map((f) => f.load()));
        return faces.map((f) => `${f.family} ${f.weight} ${f.status}`);
      });
      const failed = fonts.filter((f) => !f.endsWith(" loaded"));
      if (fonts.length === 0 || failed.length) throw new Error(`PDF fonts failed to load: ${failed.join(", ") || "none"}`);

      const pdf = await page.pdf({
        width: PAGE.width,
        height: PAGE.height,
        margin: {
          top: inches(PAGE.marginTop),
          bottom: inches(PAGE.marginBottom),
          left: inches(PAGE.marginSide),
          right: inches(PAGE.marginSide),
        },
        printBackground: true,
        displayHeaderFooter: true,
        headerTemplate: "<span></span>",
        footerTemplate: footerHtml,
        tagged: true,
        outline: false,
        timeout: RENDER_TIMEOUT_MS,
      });
      return Buffer.from(pdf);
    } finally {
      await page.close().catch(() => {});
    }
  }

  async close(): Promise<void> {
    const pending = this.browser;
    this.browser = null;
    if (pending) await (await pending.catch(() => null))?.close().catch(() => {});
  }
}
