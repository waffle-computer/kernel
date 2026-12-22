import { resolve, relative } from "node:path"
import { expect, test } from "bun:test"
import {
  kernelWorkerFlows,
  runtimeSize,
  splitGraph,
  type SplitGraph,
} from "../tooling/runtime-size"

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

test("every kernel-worker flow names an eager module or a real dynamic entry", async () => {
  const flows = kernelWorkerFlows(await splitGraph(["browser/fs-worker.ts"]), {
    pageGzip: 0,
    guestAdapterGzip: 0,
  })
  expect(flows.opfs.installUnion).toBe(flows.opfs.firstGuest)
  expect(flows.opfs.firstGuest).toBeLessThanOrEqual(flows.totalEmitted)
})

test("the full core keeps all exports without loading the process service", async () => {
  const root = resolve(import.meta.dir, "..")
  const build = await Bun.build({
    entrypoints: [resolve(root, "core/index.ts")],
    target: "browser",
    format: "esm",
    minify: true,
    metafile: true,
  })
  expect(build.success).toBe(true)
  if (!build.metafile) throw new Error("missing full-core build metadata")
  const outputs = Object.values(build.metafile.outputs)
  expect(outputs).toHaveLength(1)
  expect(outputs[0]?.exports.toSorted()).toEqual(["Wasi", "WasiExit", "dirname", "normalize"])
  const processInputs = Object.keys(build.metafile.inputs)
    .map((path) => relative(root, resolve(path)))
    .filter((path) => path.startsWith("proc/"))
  processInputs.sort()
  expect(processInputs).toEqual(["proc/intrinsics/core.ts"])
})

for (const entry of ["core/index.ts", "proc/index.ts"]) {
  test(`${entry} excludes the network loader, native implementation and WASM assets`, async () => {
    const root = resolve(import.meta.dir, "..")
    const build = await Bun.build({
      entrypoints: [resolve(root, entry)],
      target: "browser",
      format: "esm",
      metafile: true,
    })
    expect(build.success).toBe(true)
    if (!build.metafile) throw new Error("missing bundle metadata")
    const inputs = Object.keys(build.metafile.inputs)
    expect(
      inputs.filter((path) =>
        /browser\/net\/(?:module|namespace)\.ts$|network\/.*\.rs$|\.wasm$/.test(path),
      ),
    ).toEqual([])
    expect(build.outputs.some((output) => output.path.endsWith(".wasm"))).toBe(false)
  })
}

const allowedLinkLeaves: Readonly<Record<string, string[]>> = {
  "index.ts": ["link/issuance.ts"],
  "browser/worker.ts": ["link/dylink.ts"],
}

for (const entry of ["index.ts", "core/index.ts", "proc/index.ts", "browser/worker.ts"]) {
  test(`${entry} excludes the linker implementation`, async () => {
    const root = resolve(import.meta.dir, "..")
    const build = await Bun.build({
      entrypoints: [resolve(root, entry)],
      target: "browser",
      format: "esm",
      metafile: true,
    })
    expect(build.success).toBe(true)
    if (!build.metafile) throw new Error("missing bundle metadata")
    expect(
      Object.keys(build.metafile.inputs)
        .filter((path) => /(?:^|\/)link\//.test(path))
        .map((path) => relative(root, resolve(path))),
    ).toEqual(allowedLinkLeaves[entry] ?? [])
  })
}

function staticEntryInputs(
  metafile: NonNullable<Awaited<ReturnType<typeof Bun.build>>["metafile"]>,
  root: string,
): Set<string> {
  const entryKey = Object.entries(metafile.outputs).find(([, output]) => output.entryPoint)?.[0]
  expect(entryKey).toBeDefined()
  const visited = new Set<string>()
  const queue = [entryKey!]
  const staticInputs = new Set<string>()
  while (queue.length > 0) {
    const key = queue.pop()!
    if (visited.has(key)) continue
    visited.add(key)
    const output = metafile.outputs[key]
    if (!output) continue
    for (const path of Object.keys(output.inputs)) staticInputs.add(relative(root, resolve(path)))
    for (const imported of output.imports) {
      if (imported.kind !== "dynamic-import") queue.push(imported.path)
    }
  }
  return staticInputs
}

test("browser/worker.ts keeps link/dylink.ts behind the lazy group/member.ts import", async () => {
  const root = resolve(import.meta.dir, "..")
  const build = await Bun.build({
    entrypoints: [resolve(root, "browser/worker.ts")],
    target: "browser",
    format: "esm",
    splitting: true,
    metafile: true,
  })
  expect(build.success).toBe(true)
  if (!build.metafile) throw new Error("missing worker build metadata")
  const staticInputs = staticEntryInputs(build.metafile, root)
  expect(Array.from(staticInputs).filter((path) => /(?:^|\/)link\//.test(path))).toEqual([])
})

test("the process broker imports only the tiny page issuance leaf", async () => {
  const root = resolve(import.meta.dir, "..")
  const build = await Bun.build({
    entrypoints: [resolve(root, "browser/process-broker.ts")],
    target: "browser",
    format: "esm",
    splitting: true,
    metafile: true,
  })
  expect(build.success).toBe(true)
  if (!build.metafile) throw new Error("missing broker build metadata")
  expect(
    Object.keys(build.metafile.inputs)
      .filter((path) => /(?:^|\/)link\//.test(path))
      .map((path) => relative(root, resolve(path))),
  ).toEqual(["link/issuance.ts"])
  const staticInputs = staticEntryInputs(build.metafile, root)
  expect(Array.from(staticInputs)).not.toContain("proc/supervisor.ts")
})

test("runtimeSize measures independent mediaWorkerGzip and audioWorkletGzip without pulling audio/media into firstSpawnGzip", async () => {
  const sizes = await runtimeSize()
  expect(sizes.mediaWorkerGzip).toBeGreaterThan(0)
  expect(sizes.audioWorkletGzip).toBeGreaterThan(0)
  const runtimeGraph = await splitGraph(["runtime.ts"])
  const firstSpawnInputs = Array.from(
    runtimeGraph.flowChunks(["browser/process-broker.ts"]),
  ).flatMap((chunk) => runtimeGraph.inputs(chunk))
  expect(firstSpawnInputs.filter((path) => /^browser\/(?:audio|media)\//.test(path))).toEqual([])
})

const SUPERVISOR = "proc/supervisor.ts"
const GUEST_CLIENT = "vfs/transport/guest-client.ts"

test("runtime preload and broker activation each import the supervisor directly", async () => {
  const root = resolve(import.meta.dir, "..")
  const { metafile } = await Bun.build({
    entrypoints: [resolve(root, "runtime.ts")],
    target: "browser",
    format: "esm",
    splitting: true,
    minify: true,
    metafile: true,
  })
  if (!metafile) throw new Error("missing runtime build metadata")
  const source = (path: string) => relative(root, resolve(path))
  const inputs = new Map(
    Object.entries(metafile.inputs).map(([path, info]) => [source(path), info]),
  )
  for (const importer of ["runtime.ts", "browser/process-broker/broker-helpers.ts"]) {
    const edges = inputs.get(importer)?.imports ?? []
    const targets = edges
      .filter((edge) => edge.kind === "dynamic-import" && edge.entryPoint)
      .map((edge) => source(edge.entryPoint!))
    expect(targets, importer).toContain(SUPERVISOR)
  }
  for (const path of [
    "proc/index.ts",
    "proc/abi.ts",
    "proc/tty/controller.ts",
    "proc/tty/discipline.ts",
  ]) {
    expect(inputs.has(path), path).toBe(false)
  }
})

test("process activation loads the supervisor but no guest filesystem client, including threaded launch", async () => {
  const graph = await splitGraph(["runtime.ts"])
  const modules = (seeds: readonly string[]) =>
    Array.from(graph.flowChunks(seeds)).flatMap(graph.inputs)
  const broker = ["browser/process-broker.ts"]
  expect(modules([])).not.toContain(SUPERVISOR)
  expect(modules(broker)).not.toContain(SUPERVISOR)
  const activation = broker.concat("proc/registry.ts", "proc/table.ts", SUPERVISOR)
  const threaded = activation.concat("browser/process-broker/threads/launch.ts")
  for (const flow of [activation, threaded]) {
    expect(modules(flow)).toContain(SUPERVISOR)
    // The page loads this client later, and only for a host command's standard streams.
    expect(modules(flow)).not.toContain(GUEST_CLIENT)
  }
})
