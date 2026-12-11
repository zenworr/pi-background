import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateHead,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
// Like Pi's own tools: a result shows at most DEFAULT_MAX_BYTES / DEFAULT_MAX_LINES, and the full output lives
// in a private file the agent can read or search. Memory keeps only enough of the end to fill one result.
export const TAIL_BYTES = 4 * DEFAULT_MAX_BYTES;
export { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES };
// Skip a partial UTF-8 character at the start of a byte slice.
function decode(buf) {
  let i = 0;
  while (i < buf.length && (buf[i] & 0xc0) === 0x80) i++;
  return buf.toString("utf8", i);
}
export function appendTail(j, chunk) {
  j.bytes += chunk.length;
  j.tail =
    j.tail.length + chunk.length <= TAIL_BYTES
      ? Buffer.concat([j.tail, chunk])
      : Buffer.concat([j.tail, chunk]).subarray(-TAIL_BYTES);
}
// The end of the output since cursor (a byte offset; default: the start). truncated means more output exists
// than shown; outputFile holds all of it.
export function readOutput(j, cursor) {
  if (
    cursor !== undefined &&
    (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > j.bytes)
  )
    throw Error("invalid: cursor outside available range");
  const from = cursor ?? 0,
    tailStart = j.bytes - j.tail.length;
  let slice = j.tail.subarray(Math.max(0, from - tailStart));
  // Stop before an incomplete UTF-8 character at the end; the next read starts there and gets it whole.
  let end = slice.length,
    back = 0;
  while (
    back < 4 &&
    end - back - 1 >= 0 &&
    (slice[end - back - 1] & 0xc0) === 0x80
  )
    back++;
  const lead = slice[end - back - 1];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  if (end - back - 1 >= 0 && need > back + 1) end = end - back - 1;
  slice = slice.subarray(0, end);
  const t = truncateTail(decode(slice));
  const cut = t.truncated || from < tailStart;
  return {
    output: t.content,
    cursor: Math.max(from, tailStart) + end,
    ...(cut ? { truncated: true } : {}),
    // Every job's output is in its file; name it always, so a result shortened later (capResult) still points there.
    ...fileFields(j, "output"),
    outputIncomplete: j.incomplete,
  };
}
export function fileFields(x, kind) {
  return x.file
    ? { [`${kind}File`]: x.file }
    : x.fileError
      ? { [`${kind}FileError`]: x.fileError }
      : {};
}
// The start of a text (evidence is usually JSON, read from the top).
export function headOf(text) {
  const h = truncateHead(text);
  // Pi's truncateHead returns nothing when the first line alone is over the limit (compact JSON is one line).
  // Show the start of that line instead, cut on a character boundary.
  if (!h.firstLineExceedsLimit) return h;
  const b = Buffer.from(text.slice(0, DEFAULT_MAX_BYTES));
  let end = Math.min(b.length, DEFAULT_MAX_BYTES);
  while (end > 0 && (b[end] & 0xc0) === 0x80) end--;
  return { ...h, content: b.toString("utf8", 0, end) };
}
// Pi's limit applies to the whole result the model sees, so measure the serialized JSON. Escaping can double
// text (quotes, backslashes), and labels or many list items add up. Shorten the long fields until it fits.
export function capResult(value) {
  const size = () => Buffer.byteLength(JSON.stringify(value));
  if (size() <= DEFAULT_MAX_BYTES) return value;
  value = { ...value };
  const cutStart = (t, n) => {
    const b = Buffer.from(t);
    let i = Math.max(0, b.length - n);
    while (i < b.length && (b[i] & 0xc0) === 0x80) i++;
    return b.toString("utf8", i);
  };
  const cutEnd = (t, n) => {
    const b = Buffer.from(t);
    let e = Math.min(b.length, n);
    while (e > 0 && (b[e] & 0xc0) === 0x80) e--;
    return b.toString("utf8", 0, e);
  };
  if (Array.isArray(value.items)) {
    value.items = value.items.map((x) =>
      x.label && Buffer.byteLength(x.label) > 200
        ? { ...x, label: cutEnd(x.label, 200) + "…" }
        : x,
    );
    const total = value.items.length;
    while (size() > DEFAULT_MAX_BYTES && value.items.length > 1)
      value.items = value.items.slice(0, Math.floor(value.items.length * 0.75));
    if (value.items.length < total) value.omitted = total - value.items.length;
    return value;
  }
  if (value.label && Buffer.byteLength(value.label) > 200)
    value.label = cutEnd(value.label, 200) + "…";
  // Job output keeps its end (errors come last); evidence keeps its start.
  for (const [k, keepEnd] of [
    ["output", true],
    ["evidence", false],
  ])
    while (
      size() > DEFAULT_MAX_BYTES &&
      typeof value[k] === "string" &&
      value[k].length > 0
    ) {
      const over = size() - DEFAULT_MAX_BYTES;
      const len = Buffer.byteLength(value[k]);
      const n = Math.max(0, len - Math.max(over, Math.ceil(len / 4)));
      value[k] = keepEnd ? cutStart(value[k], n) : cutEnd(value[k], n);
      value.truncated = true;
    }
  return value;
}
