import crypto from "node:crypto";
import type { PdfRenderer } from "../../server/pdf/renderer.js";

/**
 * Stands in for Chrome in flow tests: returns a small, valid-looking PDF whose bytes depend on the
 * HTML (so different receipts give different files), and can fail or stall on demand.
 */
export class FakePdfRenderer implements PdfRenderer {
  calls = 0;
  /** Throw on the next render(s). */
  fail = false;
  /** Milliseconds each render takes, to overlap concurrent requests. */
  delayMs = 0;
  /** Runs during render, after the issue flow has peeked at the number and before it writes. */
  duringRender?: () => void;
  lastHtml = "";

  async render(html: string): Promise<Buffer> {
    this.calls += 1;
    this.lastHtml = html;
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    this.duringRender?.();
    if (this.fail) throw new Error("simulated Chrome failure");
    const digest = crypto.createHash("sha256").update(html).digest("hex");
    return Buffer.from(`%PDF-1.4\n% fake receipt for tests\n% ${digest}\n${"%".repeat(80)}\n%%EOF\n`, "latin1");
  }

  async close(): Promise<void> {}
}
