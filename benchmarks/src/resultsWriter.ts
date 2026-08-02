import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const resultsDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "results",
);

export interface BenchResult {
  name: string;
  ranAt: string;
  [key: string]: unknown;
}

/** Writes one benchmark's output as `results/<name>.json`, picked up later by renderReport.ts. */
export async function writeResult(name: string, data: Record<string, unknown>): Promise<void> {
  await mkdir(resultsDir, { recursive: true });
  const result: BenchResult = { name, ranAt: new Date().toISOString(), ...data };
  const file = path.join(resultsDir, `${name}.json`);
  await writeFile(file, JSON.stringify(result, null, 2) + "\n", "utf8");
  console.log(`wrote ${path.relative(process.cwd(), file)}`);
}
