import {
  DefaultResourceLoader,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
const cwd = await mkdtemp(join(tmpdir(), "pi-bg-loader-")),
  samples = [[], []];
try {
  for (let i = 0; i < 101; i++) {
    for (const n of i % 2 ? [1, 0] : [0, 1]) {
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir: cwd,
        noExtensions: true,
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
        noContextFiles: true,
        additionalExtensionPaths: n ? [resolve("src/index.mjs")] : [],
        settingsManager: SettingsManager.inMemory({}),
      });
      const start = performance.now();
      await loader.reload();
      const ms = performance.now() - start;
      assert.deepEqual(loader.getExtensions().errors, []);
      assert.equal(loader.getExtensions().extensions.length, n);
      samples[n].push(ms);
    }
  }
  let deltas = samples[1]
    .slice(1)
    .map((v, i) => v - samples[0][i + 1])
    .sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      n: deltas.length,
      cold: samples.map((a) => a[0]),
      pairedWarmDeltaMs: { median: deltas[50], p95: deltas[95] },
    }),
  );
} finally {
  await rm(cwd, { recursive: true, force: true });
}
