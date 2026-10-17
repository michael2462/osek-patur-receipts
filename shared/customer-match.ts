/**
 * Customer-name matching for the duplicate warning and the list search.
 * A match only ever produces a warning; customers are never merged or blocked automatically.
 */

const FINAL_LETTERS: Record<string, string> = { ך: "כ", ם: "מ", ן: "נ", ף: "פ", ץ: "צ" };
/** Legal-form suffixes that don't distinguish one customer from another. */
const IGNORED_TOKENS = new Set(["בעמ", "ltd", "inc", "llc"]);

/** "  דנה כהן-לוי בע״מ " → "דנה כהנ לוי". Lowercase, no niqqud, no final letters, no quotes. */
export function normalizeName(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\p{M}/gu, "") // niqqud, cantillation and other combining marks
    .replace(/[ךםןףץ]/g, (c) => FINAL_LETTERS[c]!)
    .replace(/["'`׳״‘’“”]/g, "") // geresh, gershayim, quotes: בע"מ → בעמ
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter((t) => t && !IGNORED_TOKENS.has(t))
    .join(" ");
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

export type NameMatchKind = "same" | "similar";

/**
 * "same":    identical after normalising, or the same words in another order.
 * "similar": a typo away (1 edit for 4+ letters, 2 for 8+), or one name's words all appear in the other
 *            ("דנה" vs "דנה כהן").
 */
export function compareNames(a: string, b: string): NameMatchKind | null {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return null;
  if (na === nb) return "same";

  const ta = na.split(" ");
  const tb = nb.split(" ");
  if ([...ta].sort().join(" ") === [...tb].sort().join(" ")) return "same";

  const longest = Math.max(na.length, nb.length);
  if (Math.min(na.length, nb.length) >= 4 && levenshtein(na, nb) <= (longest >= 8 ? 2 : 1)) return "similar";

  const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  if (short.some((t) => t.length >= 3) && short.every((t) => long.includes(t))) return "similar";

  return null;
}

/** Case/niqqud/final-letter-insensitive substring search used by the customer list. */
export function nameIncludes(name: string, query: string): boolean {
  const q = normalizeName(query);
  return !q || normalizeName(name).includes(q);
}
