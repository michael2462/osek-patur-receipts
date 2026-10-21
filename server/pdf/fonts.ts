import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/**
 * The PDF font: Heebo (SIL OFL 1.1), bundled with the app via @fontsource and inlined as data: URLs,
 * so every PDF embeds the same font whatever is installed on the machine. The family name is unique
 * on purpose: a locally installed "Heebo" can never be picked instead.
 */
export const PDF_FONT_FAMILY = "ReceiptHeebo";

const SUBSETS = ["hebrew", "latin", "latin-ext"] as const;
const WEIGHTS = [400, 700] as const;

/** Resolved on first use, so a missing font package fails a render (clearly) instead of the app's start. */
const fontsDir = () => path.dirname(createRequire(import.meta.url).resolve("@fontsource/heebo/400.css"));

/** unicode-range per subset, read from the package's own CSS so it never drifts from the font files. */
function unicodeRanges(weight: number): Map<string, string> {
  const css = fs.readFileSync(path.join(fontsDir(), `${weight}.css`), "utf8");
  const ranges = new Map<string, string>();
  for (const m of css.matchAll(/heebo-([a-z-]+)-\d+-normal \*\/\s*@font-face\s*\{([^}]*)\}/g)) {
    const range = /unicode-range:\s*([^;]+);/.exec(m[2]!)?.[1];
    if (range) ranges.set(m[1]!, range.trim());
  }
  return ranges;
}

let cached: string | null = null;

/** @font-face rules for Regular (400) and Bold (700), Hebrew + Latin. */
export function fontFaceCss(): string {
  if (cached) return cached;
  const rules: string[] = [];
  for (const weight of WEIGHTS) {
    const ranges = unicodeRanges(weight);
    for (const subset of SUBSETS) {
      const range = ranges.get(subset);
      if (!range) throw new Error(`Heebo ${subset} ${weight}: unicode-range not found in @fontsource/heebo`);
      const data = fs.readFileSync(path.join(fontsDir(), "files", `heebo-${subset}-${weight}-normal.woff2`));
      rules.push(
        `@font-face{font-family:"${PDF_FONT_FAMILY}";font-style:normal;font-weight:${weight};font-display:block;` +
          `src:url(data:font/woff2;base64,${data.toString("base64")}) format("woff2");unicode-range:${range};}`,
      );
    }
  }
  cached = rules.join("\n");
  return cached;
}
