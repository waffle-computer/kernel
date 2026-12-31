import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, relative } from "node:path"
import { expect, test } from "bun:test"
import { runtimeSize, splitGraph, type SplitGraph } from "../tooling/runtime-size"
import { RETIRED_CORE } from "../tooling/tarball-smoke.ts"

const FLOW_FIXTURE = resolve(import.meta.dir, "fixtures/size-flows")

/** Each chunk as its sorted source modules, chunks sorted, so assertions name exact unions. */
function describeChunks(graph: SplitGraph, chunks: ReadonlySet<string>): string[][] {
  const described = Array.from(chunks, (chunk) => graph.inputs(chunk).toSorted())
  described.sort((a, b) => a.join().localeCompare(b.join()))
  return described
}

test("flow rows seed dynamic entries and count each shared chunk once", async () => {
  const graph = await splitGraph(["entry.ts"], FLOW_FIXTURE)
  const flow = (imports: readonly string[]) => describeChunks(graph, graph.flowChunks(imports))
  const eager = ["eager.ts", "entry.ts"]
  expect(flow([])).toEqual([eager])
  // Naming an eager module adds nothing.
  expect(flow(["eager.ts"])).toEqual([eager])
  // The bootstrap entry chunk counts even though its implementation lives in a shared chunk.
  expect(flow(["disk-bootstrap.ts"])).toEqual([["disk-bootstrap.ts"], ["disk-impl.ts"], eager])
  expect(flow(["disk-bootstrap.ts", "other.ts"])).toEqual([
    ["disk-bootstrap.ts"],
    ["disk-impl.ts"],
    eager,
    ["other.ts"],
  ])
  // Opening a root loads the root request's chunks, never the separate view request's.
  expect(flow(["root.ts"])).toEqual([eager, ["handle-common.ts"], ["root.ts"]])
  expect(flow(["view.ts"])).toEqual([eager, ["handle-common.ts"], ["view.ts"]])
  // A module the worker never passes to `import()` cannot seed a flow.
  expect(() => graph.flowChunks(["disk-impl.ts"])).toThrow("neither eager nor a dynamic entry")

  // Every chunk counts once: the union of all requests is exactly the emitted graph.
  const all = graph.flowChunks(["disk-bootstrap.ts", "other.ts", "root.ts", "view.ts"])
  expect(all.size).toBe(7)
  expect(graph.gzip(all)).toBe(graph.totalGzip)
})

const PACKAGE_ROOT = resolve(import.meta.dir, "..")
/** The Workers the kernel starts. */
const KERNEL_WORKERS = [
  "kernel/worker/worker.ts",
  "kernel/lane/worker.ts",
  "kernel/page/disk-worker.ts",
] as const

/** The source modules `entry` can load, without the Workers it starts. */
async function inputsOf(entry: string, root = PACKAGE_ROOT): Promise<readonly string[]> {
  const build = await Bun.build({
    entrypoints: [resolve(root, entry)],
    target: "browser",
    format: "esm",
    metafile: true,
  })
  expect(build.success).toBe(true)
  if (!build.metafile) throw new Error("missing bundle metadata")
  return Object.keys(build.metafile.inputs).map((path) => relative(root, resolve(path)))
}
const retiredIn = (inputs: readonly string[]): string[] =>
  inputs.filter((path) => RETIRED_CORE.test(path))

test("a page that loads the runtime loads no program Worker, sound, media or linker", async () => {
  const inputs = await inputsOf("index.ts")
  expect(inputs).toContain("kernel/page/system.ts")
  for (const worker of KERNEL_WORKERS) expect(inputs).not.toContain(worker)
  expect(inputs.filter((path) => /^browser\/(?:audio|media|gpu)\//.test(path))).toEqual([])
  expect(inputs.filter((path) => path.startsWith("link/"))).toEqual([])
})

test("pages and Workers use the packaged core without the test harness", async () => {
  const binding = "kernel/core/core.ts"
  for (const entry of ["index.ts"].concat(KERNEL_WORKERS)) {
    const inputs = await inputsOf(entry)
    expect(inputs, entry).toContain(binding)
    expect(retiredIn(inputs), entry).toEqual([])
    expect(inputs, entry).not.toContain("kernel/worker/driver.ts")
    const fixtures = inputs.filter(
      (path) => path.startsWith("tests/") || path.startsWith("../../lab/"),
    )
    expect(fixtures, entry).toEqual([])
  }
  const graph = await splitGraph(["index.ts"])
  for (const chunk of graph.flowChunks([])) expect(graph.inputs(chunk)).not.toContain(binding)
})

test("a bundle that reaches the retired core is found, also behind a later import", async () => {
  const root = await mkdtemp(join(tmpdir(), "waffle-retired-core-"))
  const retired = "kernel/core-ts/calls.ts"
  try {
    await mkdir(join(root, "kernel/core-ts"), { recursive: true })
    await writeFile(join(root, retired), "export const answer = 1\n")
    await writeFile(join(root, "now.ts"), `export { answer } from "./${retired}"\n`)
    await writeFile(join(root, "later.ts"), `export const later = () => import("./${retired}")\n`)
    for (const entry of ["now.ts", "later.ts"])
      expect(retiredIn(await inputsOf(entry, root)), entry).toEqual([retired])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("the sizes measure every Worker of the kernel and both device entries", async () => {
  const sizes = await runtimeSize()
  // An entry that holds only types leaves an empty file, which still has some bytes.
  for (const [name, gzip] of Object.entries(sizes)) expect(gzip, name).toBeGreaterThan(1000)
  expect(sizes.runtimeEagerGzip).toBeLessThanOrEqual(sizes.runtimeGzip)
})

/** Two are the page's own, and the others the start with what it shares with downloads that need no system or little of it. */
const MOST_FILES = 10
const FOR_LATER = [
  "kernel/page/api/files/calls.ts",
  "kernel/page/own/files/contents.ts",
  "kernel/page/api/catalog/collection.ts",
  "kernel/page/api/catalog/installer.ts",
] as const
test("a page starts with few files, because what it loads later doesn't cut the start up", async () => {
  // `kernel/page/own/machine.ts` says how. Each file more can keep the first prompt waiting over HTTP/1.1.
  const graph = await splitGraph(["index.ts"])
  const start = graph.flowChunks(["kernel/page/own/machine.ts"])
  expect(start.size).toBeLessThanOrEqual(MOST_FILES)
  // Nor does it bring what is for later, see `kernel/page/api/later.ts`.
  const modules = Array.from(start).flatMap((chunk) => graph.inputs(chunk))
  expect(modules).toContain("kernel/page/system.ts")
  for (const later of FOR_LATER) expect(modules).not.toContain(later)
})
