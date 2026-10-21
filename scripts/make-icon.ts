/**
 * Generates the app icon: desktop/resources/icon.ico (16–256 px) and icon.png (512 px).
 *   npx tsx scripts/make-icon.ts
 * Rasterised by the installed Chrome/Edge; the outputs are committed, so building doesn't need this.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { findBrowserExecutable } from "../server/pdf/renderer.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "desktop", "resources");

// A receipt with a torn edge on the app's accent blue. Small sizes drop the text lines.
const svg = (detail: boolean) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#2a6cf0"/><stop offset="1" stop-color="#1550c4"/>
    </linearGradient>
  </defs>
  <rect x="8" y="8" width="240" height="240" rx="56" fill="url(#bg)"/>
  <path d="M68 44 h120 a8 8 0 0 1 8 8 v156 l-16 -12 l-16 12 l-16 -12 l-16 12 l-16 -12 l-16 12 l-16 -12 l-16 12 v-156 a8 8 0 0 1 8 -8 z" fill="#fff"/>
  ${
    detail
      ? `<rect x="88" y="76" width="80" height="12" rx="6" fill="#1b5fe0"/>
         <rect x="88" y="104" width="80" height="9" rx="4.5" fill="#c9d6f3"/>
         <rect x="88" y="124" width="56" height="9" rx="4.5" fill="#c9d6f3"/>
         <rect x="88" y="156" width="80" height="16" rx="8" fill="#1b5fe0"/>`
      : `<rect x="86" y="80" width="84" height="20" rx="10" fill="#1b5fe0"/>
         <rect x="86" y="140" width="84" height="22" rx="11" fill="#1b5fe0"/>`
  }
</svg>`;

const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];

const browser = await puppeteer.launch({ executablePath: findBrowserExecutable(process.env.CHROME_PATH) ?? undefined, headless: true });
const page = await browser.newPage();
async function raster(size: number): Promise<Buffer> {
  await page.setViewport({ width: size, height: size, deviceScaleFactor: 1 });
  await page.setContent(
    `<html><body style="margin:0;background:transparent">${svg(size >= 40).replace("<svg ", `<svg width="${size}" height="${size}" `)}</body></html>`,
  );
  return Buffer.from(await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } }));
}

const pngs = new Map<number, Buffer>();
for (const s of sizes) pngs.set(s, await raster(s));
const big = await raster(512);
await browser.close();

// ICO with PNG-compressed entries (supported since Windows Vista).
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
const entries: Buffer[] = [];
const images: Buffer[] = [];
let offset = 6 + 16 * sizes.length;
for (const s of sizes) {
  const png = pngs.get(s)!;
  const e = Buffer.alloc(16);
  e.writeUInt8(s >= 256 ? 0 : s, 0);
  e.writeUInt8(s >= 256 ? 0 : s, 1);
  e.writeUInt8(0, 2);
  e.writeUInt8(0, 3);
  e.writeUInt16LE(1, 4);
  e.writeUInt16LE(32, 6);
  e.writeUInt32LE(png.length, 8);
  e.writeUInt32LE(offset, 12);
  offset += png.length;
  entries.push(e);
  images.push(png);
}
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "icon.ico"), Buffer.concat([header, ...entries, ...images]));
fs.writeFileSync(path.join(out, "icon.png"), big);
fs.writeFileSync(path.join(out, "icon.svg"), svg(true).trim() + "\n");
console.log(`icon.ico (${sizes.join(", ")} px), icon.png (512 px) → ${out}`);
