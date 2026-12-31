/** What the package promises to bundlers: its `sideEffects`, and the modules that this checkout has built. */
import { expect, test } from "bun:test"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import manifest from "../package.json" with { type: "json" }
import { KERNEL, prepareKernel, WAFFLIFY } from "../tooling/program-tools-package.ts"
import { assertWasmAssets, unwantedEntries } from "../tooling/tarball-smoke.ts"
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
test("a bundler keeps the Workers of the kernel", async () => {
  for (const worker of [
    "kernel/worker/worker.ts",
    "kernel/lane/worker.ts",
    "kernel/page/disk-worker.ts",
    "kernel/tabs/disk-worker.ts",
  ]) {
    expect(await keptOf(worker), worker).toContain(worker)
  }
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

const [core, lanes] = KERNEL.modules.map((module) => join(KERNEL.folder, module)) as [
  string,
  string,
]
const checksums = join(KERNEL.folder, KERNEL.checksums)

/** Copies the modules as an archive has them, below a folder or below its `dist`. */
function copyModules(target: string): void {
  for (const { folder, modules, checksums } of [WAFFLIFY, KERNEL]) {
    mkdirSync(join(target, folder), { recursive: true })
    for (const file of modules.concat(checksums))
      copyFileSync(join(packageRoot, folder, file), join(target, folder, file))
  }
}
/** The folder is outside of any repository, like an extracted archive. */
async function withPacked(work: (packed: string) => Promise<void> | void): Promise<void> {
  const packed = mkdtempSync(join(tmpdir(), "waffle-packed-modules-"))
  try {
    copyModules(packed)
    copyModules(join(packed, "dist"))
    await work(packed)
  } finally {
    rmSync(packed, { recursive: true, force: true })
  }
}

test("an extracted archive checks its core and builds nothing", () =>
  withPacked((packed) => {
    prepareKernel(packed)
    for (const module of [core, lanes]) {
      rmSync(join(packed, module))
      expect(() => prepareKernel(packed), module).toThrow(/ENOENT/)
      writeFileSync(join(packed, module), "corrupt")
      expect(() => prepareKernel(packed), module).toThrow(/Kernel artifact checksum mismatch/)
      copyFileSync(join(packageRoot, module), join(packed, module))
    }
    copyFileSync(join(packageRoot, core), join(packed, lanes))
    copyFileSync(join(packageRoot, lanes), join(packed, core))
    expect(() => prepareKernel(packed)).toThrow(/Kernel artifact checksum mismatch/)
  }))

test("an archive needs both modules and their checksums, for bundlers and for Node", () =>
  withPacked(async (packed) => {
    await assertWasmAssets(packed)
    const files = [core, lanes, checksums]
    for (const path of files.concat(files.map((file) => join("dist", file)))) {
      const copy = join(packed, path)
      const bytes = readFileSync(copy)
      rmSync(copy)
      await expect(assertWasmAssets(packed), `without ${path}`).rejects.toThrow(/ENOENT/)
      writeFileSync(copy, "corrupt")
      await expect(assertWasmAssets(packed), path).rejects.toThrow(/checksum|archive changed/)
      writeFileSync(copy, bytes)
    }
    // Each folder has all its files, and two of them have changed places.
    for (const folder of ["", "dist"]) {
      copyFileSync(join(packageRoot, core), join(packed, folder, lanes))
      copyFileSync(join(packageRoot, lanes), join(packed, folder, core))
      await expect(assertWasmAssets(packed), folder).rejects.toThrow(/checksum|archive changed/)
      for (const file of [core, lanes])
        copyFileSync(join(packageRoot, file), join(packed, folder, file))
    }
    await assertWasmAssets(packed)
  }))

test("an archive with the retired core is refused, for bundlers and for Node", () => {
  const clean = [
    "package/kernel/core/kernel.wasm",
    "package/dist/kernel/core/core.js",
    "package/kernel/core.ts",
  ]
  expect(unwantedEntries(clean)).toEqual([])
  for (const entry of [
    "package/kernel/core-ts/combined/calls.ts",
    "package/dist/kernel/core-ts/combined/calls.js",
  ])
    expect(unwantedEntries(clean.concat(entry))).toEqual([entry])
})
