/** Surrogate-safe string helpers. JS strings are UTF-16; a raw `.slice()` can cut an
 *  astral char (emoji) in half, leaving a lone surrogate that JSON.stringify emits as
 *  `\ud83d` — upstream parsers (serde_json) reject it with "unexpected end of hex escape". */

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/** `s.slice(start, end)` that never splits a surrogate pair (drops the half-char instead). */
export function safeSlice(s: string, start = 0, end: number = s.length): string {
  const len = s.length;
  if (start < 0) start = Math.max(0, len + start);
  if (end < 0) end = Math.max(0, len + end);
  start = Math.min(start, len);
  end = Math.min(end, len);
  if (start < len && isLow(s.charCodeAt(start)) && start > 0 && isHigh(s.charCodeAt(start - 1))) start++;
  if (end > 0 && end < len && isHigh(s.charCodeAt(end - 1)) && isLow(s.charCodeAt(end))) end--;
  return start >= end ? '' : s.slice(start, end);
}

/** Replace lone surrogates with U+FFFD. */
export function toWellFormed(s: string): string {
  const w = (s as string & { toWellFormed?: () => string }).toWellFormed;
  if (typeof w === 'function') return w.call(s);
  return s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd');
}

/** JSON.stringify that scrubs lone surrogates from every string value. */
export function stringifyWellFormed(v: unknown): string {
  return JSON.stringify(v, (_k, val) => (typeof val === 'string' ? toWellFormed(val) : val));
}
