/** What `sideEffects` in `package.json` promises to bundlers. */
import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import manifest from "../package.json" with { type: "json" }
import { READS_TYPE_ERROR } from "./kernel/runner/worker-entries.ts"

const packageRoot = resolve(import.meta.dir, "..")

/** The files that are left of one that is imported only for what it does. */
async function keptOf(path: string): Promise<string[]> {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-side-effects-"))
  try {
    const entry = join(scratch, "entry.ts")
    await writeFile(entry, `import ${JSON.stringify(resolve(packageRoot, path))}\n`)
    const { outputs, metafile } = await Bun.build({
      entrypoints: [entry],
      target: "browser",
      metafile: true,
    })
    expect(outputs).toHaveLength(1)
    return Object.values(metafile!.outputs)
      .flatMap(({ inputs }) => Object.entries(inputs))
      .filter(([, { bytesInOutput }]) => bytesInOutput > 0)
      .map(([input]) => relative(packageRoot, resolve(input)))
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

test("sideEffects lists existing source and dist targets", () => {
  for (const entry of manifest.sideEffects) {
    if (!entry.includes("*")) {
      expect(existsSync(resolve(packageRoot, entry)), entry).toBe(true)
      continue
    }
    const matches = new Bun.Glob(entry.replace(/^\.\//, "")).scanSync({ cwd: packageRoot })
    expect(Array.from(matches), entry).not.toBeEmpty()
  }
})
test("a bundler keeps the Workers of the kernel, and what they load for its effect", async () => {
  const added = "kernel/core-ts/terminals/install.ts"
  for (const worker of [
    "kernel/worker/worker.ts",
    "kernel/lane/worker.ts",
    "kernel/page/disk-worker.ts",
    "kernel/tabs/disk-worker.ts",
  ]) {
    const kept = await keptOf(worker)
    expect(kept, worker).toContain(worker)
    expect(kept, worker).toContain(added)
  }
  expect(await keptOf("kernel/core-install.ts")).toContain(added)
})
test("a bundler keeps the line that protects a page in WebKit", async () => {
  const entrypoints = [
    "kernel/worker/worker.ts",
    "kernel/lane/worker.ts",
    "browser/display/service-worker.ts",
    "browser/display/worker-entry.ts",
  ]
  for (const entry of entrypoints) {
    const { outputs } = await Bun.build({
      entrypoints: [resolve(packageRoot, entry)],
      target: "browser",
      minify: true,
    })
    expect(await outputs[0]!.text(), entry).toMatch(READS_TYPE_ERROR)
  }
})
