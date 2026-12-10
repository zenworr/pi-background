const MAX = 16384;
export function readOutput(j, cursor = 0) {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > j.end)
    throw Error("invalid: cursor outside available range");
  let start = Math.max(cursor, j.end - MAX);
  const offset = j.end - j.tail.length;
  if (/[\uDC00-\uDFFF]/u.test(j.tail[start - offset] ?? "")) start++;
  return {
    output: j.tail.slice(start - offset),
    cursor: j.end,
    dropped: start - cursor,
    outputIncomplete: j.incomplete,
  };
}
