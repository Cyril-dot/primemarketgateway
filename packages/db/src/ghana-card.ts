/**
 * Ghana Card numbers.
 *
 * Printed format: GHA-XXXXXXXXX-X — nine digits, a dash, one digit.
 * Registration is strict (owner order, 2026-12-13): no application
 * submits, and no merchant goes live, without a card number in this
 * format on file alongside the uploaded front and back.
 *
 * This checks FORMAT only. Whether the number is real, and whether
 * it matches the card in the photographs, is the reviewer's call —
 * that is the whole point of the approval step.
 */

const GHANA_CARD_NUMBER = /^GHA-\d{9}-\d$/;

/**
 * Trim, drop internal spaces and upper-case, so "gha-123456789-0"
 * typed on a phone is the same number as the one printed on the
 * card. The dashes themselves are required — a bare run of digits
 * is too easy to mistype into a different person's number.
 */
export function normalizeGhanaCardNumber(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\s+/g, "").toUpperCase();
  return normalized ? normalized : null;
}

export function isValidGhanaCardNumber(value: unknown): boolean {
  const normalized = normalizeGhanaCardNumber(value);
  return normalized !== null && GHANA_CARD_NUMBER.test(normalized);
}

/** The one message every surface shows for a bad number. */
export const GHANA_CARD_NUMBER_MESSAGE =
  "Enter the Ghana Card number exactly as printed, like GHA-123456789-0.";
