import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFileSync, statSync } from "node:fs";
import { mkdir, writeFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
// User preferences for this extension, stored next to Pi's own settings. Missing file means defaults.
const DEFAULTS = Object.freeze({ compactBeforeWake: true });
const filename = () => join(getAgentDir(), "background.json");
let cached, stamp;
// Other Pi processes share this file, so check its modification time on each use (a cheap stat) and reread
// when it changed.
export function settings() {
  let now;
  try {
    now = statSync(filename()).mtimeMs;
  } catch {
    now = 0;
  }
  if (!cached || now !== stamp) {
    stamp = now;
    try {
      const v = JSON.parse(readFileSync(filename(), "utf8"));
      cached = {
        ...DEFAULTS,
        ...(typeof v?.compactBeforeWake === "boolean"
          ? { compactBeforeWake: v.compactBeforeWake }
          : {}),
      };
    } catch {
      cached = { ...DEFAULTS };
    }
  }
  return cached;
}
export async function update(patch) {
  const next = { ...settings(), ...patch };
  await mkdir(getAgentDir(), { recursive: true });
  const tmp = filename() + "." + randomUUID();
  try {
    await writeFile(tmp, JSON.stringify(next) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    await rename(tmp, filename());
  } finally {
    await rm(tmp, { force: true });
  }
  cached = undefined;
  return next;
}
export function reload() {
  cached = undefined;
}
