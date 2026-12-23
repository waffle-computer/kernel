import { gzipSync } from "node:zlib"
import { relative, resolve } from "node:path"

const PACKAGE_ROOT = resolve(import.meta.dir, "..")

async function bundle(entrypoint: string, independent = false): Promise<number> {
  const result = await Bun.build({
    entrypoints: [entrypoint],
    target: "browser",
    format: "esm",
    minify: true,
    metafile: independent,
  })
  if (!result.success) throw new Error(result.logs.map(String).join("\n"))
  if (independent) checkIndependentBundle(entrypoint, result.metafile)
  const output = result.outputs.find((output) => output.path.endsWith(".js"))
  if (!output) throw new Error(`Missing bundle for ${entrypoint}`)
  return gzipSync(Buffer.from(await output.arrayBuffer()), { level: 9 }).length
}

// Split builds use the same flags as `bundle()` plus code splitting:
// `Bun.build({ target: "browser", format: "esm", minify: true, splitting: true, metafile: true })`,
// and every emitted `.js` chunk is measured with gzip level 9.
export interface SplitGraph {
  /** Gzip of every chunk the build emits. */
  readonly totalGzip: number
  /**
   * Chunks loaded by the first entry point plus the named dynamic imports: the static
   * (`import-statement`) closure of the entry chunk and of each output whose metafile
   * `entryPoint` is a named module. A module that is already in the entry's static closure adds
   * nothing. Any other module throws, because the worker never imports it by name.
   */
  readonly flowChunks: (dynamicImports: readonly string[]) => ReadonlySet<string>
  /** Gzip of a set of chunks; each chunk counts once. */
  readonly gzip: (chunks: ReadonlySet<string>) => number
  /** Source modules bundled into a chunk, relative to the build root. */
  readonly inputs: (chunk: string) => readonly string[]
}

/** Build `entrypoints` (relative to `root`) with code splitting and index the metafile. */
export async function splitGraph(
  entrypoints: readonly string[],
  root = PACKAGE_ROOT,
): Promise<SplitGraph> {
  const result = await Bun.build({
    entrypoints: entrypoints.map((entry) => resolve(root, entry)),
    target: "browser",
    format: "esm",
    minify: true,
    splitting: true,
    metafile: true,
  })
  if (!result.success || !result.metafile) throw new Error(result.logs.map(String).join("\n"))
  const outputs = result.metafile.outputs
  const gzipByChunk = new Map<string, number>()
  let totalGzip = 0
  for (const output of result.outputs) {
    if (!output.path.endsWith(".js")) continue
    const gz = gzipSync(Buffer.from(await output.arrayBuffer()), { level: 9 }).length
    totalGzip += gz
    gzipByChunk.set(output.path, gz)
    gzipByChunk.set(output.path.replace(/^\.\//, ""), gz)
  }
  const relativeToRoot = (path: string) => relative(root, resolve(path))
  const chunkByEntry = new Map<string, string>()
  const chunkByModule = new Map<string, string>()
  for (const [key, output] of Object.entries(outputs)) {
    if (output.entryPoint) chunkByEntry.set(relativeToRoot(output.entryPoint), key)
    for (const input of Object.keys(output.inputs)) chunkByModule.set(relativeToRoot(input), key)
  }
  const staticClosure = (seeds: readonly string[]): Set<string> => {
    const seen = new Set<string>()
    const queue = seeds.slice()
    while (queue.length > 0) {
      const key = queue.pop()!
      if (seen.has(key)) continue
      seen.add(key)
      for (const imp of outputs[key]?.imports ?? []) {
        if (imp.kind === "import-statement" && outputs[imp.path] !== undefined) queue.push(imp.path)
      }
    }
    return seen
  }
  const entry = entrypoints[0]!
  const entryChunk = chunkByEntry.get(entry)
  if (entryChunk === undefined) throw new Error(`${entry} has no entry chunk`)
  const flowChunks = (dynamicImports: readonly string[]): ReadonlySet<string> => {
    const seeds = [entryChunk]
    const nonEntries: string[] = []
    for (const module of dynamicImports) {
      const chunk = chunkByEntry.get(module)
      if (chunk !== undefined) {
        seeds.push(chunk)
        continue
      }
      nonEntries.push(module)
    }
    const loaded = staticClosure(seeds)
    for (const module of nonEntries) {
      const holder = chunkByModule.get(module)
      if (holder === undefined || !loaded.has(holder))
        throw new Error(`${module} is neither eager nor a dynamic entry of the ${entry} build`)
    }
    return loaded
  }
  const gzip = (chunks: ReadonlySet<string>): number => {
    let sum = 0
    for (const chunk of chunks) {
      const gzip = gzipByChunk.get(chunk)
      if (gzip === undefined) throw new Error(`Missing JavaScript output for ${chunk}`)
      sum += gzip
    }
    return sum
  }
  const inputs = (chunk: string): readonly string[] =>
    Object.keys(outputs[chunk]?.inputs ?? {}).map(relativeToRoot)
  return { totalGzip, flowChunks, gzip, inputs }
}

function checkIndependentBundle(entrypoint: string, metadata: Bun.BuildOutput["metafile"]): void {
  if (!metadata) throw new Error(`Missing build metadata for ${entrypoint}`)
  const dependencies = Object.keys(metadata.inputs)
  const runtime = dependencies.filter((path) =>
    /(^|\/)(runtime|kernel\/page\/system)\.ts$/.test(path),
  )
  if (runtime.length) throw new Error(`${entrypoint} loaded runtime owners: ${runtime.join(", ")}`)
}

export async function runtimeSize(root = PACKAGE_ROOT) {
  const [
    runtimeGraph,
    programWorkerGzip,
    laneWorkerGzip,
    diskWorkerGzip,
    admissionWorkerGzip,
    workspacesGzip,
    previewGzip,
    mediaWorkerGzip,
    audioWorkletGzip,
  ] = await Promise.all([
    splitGraph(["runtime.ts"], root),
    bundle(resolve(root, "kernel/worker/worker.ts")),
    bundle(resolve(root, "kernel/lane/worker.ts")),
    bundle(resolve(root, "kernel/page/disk-worker.ts")),
    bundle(resolve(root, "kernel/worker/admission-worker.ts")),
    bundle(resolve(root, "workspaces.ts"), true),
    bundle(resolve(root, "preview/index.ts"), true),
    bundle(resolve(root, "browser/media/worker-entry.ts"), true),
    bundle(resolve(root, "browser/audio/worklet.ts"), true),
  ])
  return {
    /** What a page loads before it starts a runtime. */
    runtimeEagerGzip: runtimeGraph.gzip(runtimeGraph.flowChunks([])),
    /** The same, with everything it can load later. */
    runtimeGzip: runtimeGraph.totalGzip,
    programWorkerGzip,
    laneWorkerGzip,
    diskWorkerGzip,
    admissionWorkerGzip,
    workspacesGzip,
    previewGzip,
    mediaWorkerGzip,
    audioWorkletGzip,
  }
}

if (import.meta.main) console.log(JSON.stringify(await runtimeSize(), null, 2))
