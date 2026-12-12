import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "spotify-optimizer-tests-"));
const outputFile = path.join(temporaryDirectory, "optimizer.test.mjs");

try {
  await build({
    absWorkingDir: root,
    entryPoints: ["tests/optimizer.test.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    packages: "external",
    outfile: outputFile,
  });

  const result = spawnSync(process.execPath, ["--test", outputFile], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}
