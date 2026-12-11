// Kept per job (UTF-16 units; up to 1 Mi more between trims). A cap remains because a job
// that floods output would otherwise exhaust Pi's memory; redirect to a file for a complete log.
export const OUTPUT_KEPT = 16 * 1024 * 1024;
// One read returns at most this much, so a single call cannot overflow the model's context. Nothing is lost:
// pass the returned cursor to continue.
export const READ_PAGE = 1024 * 1024;
const high = (c) => /[\uD800-\uDBFF]/u.test(c ?? "");
const low = (c) => /[\uDC00-\uDFFF]/u.test(c ?? "");
// Page [from, from + READ_PAGE) of a string without splitting a surrogate pair.
export function page(text, from) {
  if (low(text[from]) && high(text[from - 1])) from++;
  let to = Math.min(text.length, from + READ_PAGE);
  if (to < text.length && high(text[to - 1])) to--;
  return { from, to };
}
// Without a cursor: the latest page. dropped counts output no longer kept in memory; skipped counts kept
// output before this page (read it with a smaller cursor).
export function readOutput(j, cursor) {
  if (
    cursor !== undefined &&
    (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > j.end)
  )
    throw Error("invalid: cursor outside available range");
  const offset = j.end - j.tail.length;
  const base = cursor ?? 0;
  const want =
    cursor === undefined
      ? Math.max(offset, j.end - READ_PAGE)
      : Math.max(base, offset);
  const { from, to } = page(j.tail, want - offset);
  return {
    output: j.tail.slice(from, to),
    cursor: to + offset,
    dropped: Math.max(0, offset - base),
    ...(cursor === undefined && from > 0 ? { skipped: from } : {}),
    ...(to + offset < j.end ? { more: true } : {}),
    outputIncomplete: j.incomplete,
  };
}
