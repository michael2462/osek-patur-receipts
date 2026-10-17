/**
 * Israeli ID / business number check (ת.ז. / ע.מ. / ח.פ.): 9 digits, Luhn-style weights 1,2,1,2…
 * Shorter inputs are left-padded with zeros, as the official algorithm specifies.
 */
export function isValidIsraeliId(value: string): boolean {
  const digits = value.trim();
  if (!/^\d{5,9}$/.test(digits)) return false;
  const padded = digits.padStart(9, "0");
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    let n = Number(padded[i]) * ((i % 2) + 1);
    if (n > 9) n -= 9;
    sum += n;
  }
  return sum % 10 === 0;
}

export function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

/** Israeli phone numbers as typed: digits with optional dashes/spaces, optional +972. */
export function isValidPhone(value: string): boolean {
  const compact = value.replace(/[\s-]/g, "");
  return /^(\+972|0)\d{8,9}$/.test(compact);
}
