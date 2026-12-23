export type StickyValidation =
  | { ok: true; value: string }
  | { ok: false; code: string };
export function validateStickyText(input: string): StickyValidation {
  if (input.length === 0) return { ok: false, code: "sticky_empty" };
  if (/^\s*$/u.test(input))
    return { ok: false, code: "sticky_whitespace_only" };
  if (/\p{Surrogate}/u.test(input))
    return { ok: false, code: "sticky_invalid_unicode" };
  const value = input.replace(/\r\n?/g, "\n");
  // Scan the entire string: forbidden controls take priority over length.
  let codePoints = 0;
  let index = 0;
  while (index < value.length) {
    const point = value.codePointAt(index) ?? 0;
    if (point <= 8 || point === 11 || point === 12 || (point >= 14 && point <= 31) || point === 127)
      return { ok: false, code: "sticky_forbidden_control" };
    index += point > 0xffff ? 2 : 1;
    codePoints++;
  }
  if (codePoints > 2000) return { ok: false, code: "sticky_too_long" };
  return { ok: true, value };
}
