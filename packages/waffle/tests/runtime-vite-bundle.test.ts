import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseSync } from "oxc-parser"
import { build, type Plugin } from "vite"
import metadata from "../package.json" with { type: "json" }
import { WAFFLIFY_ASSETS } from "../tooling/program-tools-package.js"
import { waffle } from "../vite.js"

// Vite copies a file named by a bare `new URL("<path>", import.meta.url)` into the build verbatim,
// or inlines it as a data URL in library mode. Only `new Worker(new URL(...), {...})` becomes a
// JavaScript Worker chunk. A raw TypeScript asset is dead weight, and a broken Worker if loaded.
const RAW_TYPESCRIPT_DATA_URL = "data:video/mp2t"
// Each case bundles the runtime and its Workers. On a busy runner the build can exceed Bun's 5 s default.
const BUILD_TIMEOUT_MS = 30_000

interface EmittedWorkerChunk {
  readonly fileName: string
  readonly modules: readonly string[]
  readonly imports: readonly string[]
  readonly dynamicImports: readonly string[]
  readonly isEntry: boolean
}

interface EmittedWorkerGraph {
  readonly worker: string
  readonly entryModule: string
  readonly chunks: readonly EmittedWorkerChunk[]
  readonly exports: readonly string[]
  readonly staticExports: number
  readonly dependents: readonly string[]
}

const DISPLAY_WORKER = "service-worker"
const PUBLIC_DISPLAY_ENTRY = metadata.exports["./workers/display"].browser
const PUBLIC_DISPLAY_WORKER = "worker-entry"
const PUBLIC_MEDIA_ENTRY = metadata.exports["./workers/media"].browser
const PUBLIC_MEDIA_MODULE = /\/browser\/media\/worker-entry\.[jt]s$/
const PUBLIC_AUDIO_WORKLET_ENTRY = metadata.exports["./workers/audio-worklet"].browser
const GPU_REPLAY_MODULE = /\/browser\/gpu\/service\.[jt]s$/
const DISPLAY_SERVICE_MODULE = /\/browser\/display\/service-worker\.[jt]s$/
const MEDIA_SERVICE_MODULE = /\/browser\/media\/service-worker\.[jt]s$/
const WAFFLIFY_PREPARE_MODULE = /\/interrupt\/wafflify-prepare\.[jt]s$/
const AUDIO_WORKLET_MODULE = /\/browser\/audio\/worklet\.[jt]s$/
const PROGRAM_WORKER = "preview1-worker"
const PUBLIC_PROGRAM_ENTRY = metadata.exports["./workers/preview1"].browser
/** The files a program Worker loads for one device, by Worker name, and the code only they need. */
const DEVICE_FILES: Readonly<Record<string, RegExp>> = {
  "gpu-guest": /\/browser\/gpu\/(?!protocol)[^/]+\.[jt]s$/,
  "audio-guest": /\/browser\/audio\/[^/]+\.[jt]s$/,
  "media-guest": /\/browser\/media\/[^/]+\.[jt]s$/,
}

const EXPECTED_SHARED_SPLIT_WORKERS: readonly string[] = [
  "fs-worker",
  "process-owner-worker",
  DISPLAY_WORKER,
]

const EXPECTED_ALL_WORKERS: readonly string[] = EXPECTED_SHARED_SPLIT_WORKERS.concat([
  "preview1-worker",
  "notification-worker",
  "opfs-io-worker",
  "support",
])

function captureEmittedWorkerGraphs(graphs: EmittedWorkerGraph[]): Plugin {
  return {
    name: "capture-emitted-worker-graphs",
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter((item) => item.type === "chunk")
      const entry = chunks.find((chunk) => chunk.isEntry)
      if (!entry) throw new Error("Expected a Worker entry chunk")
      const dependents = chunks
        .filter((chunk) => chunk.imports.concat(chunk.dynamicImports).includes(entry.fileName))
        .map((chunk) => chunk.fileName)
      const parsed = parseSync(entry.fileName, entry.code)
      graphs.push({
        worker: entry.name,
        entryModule: entry.facadeModuleId ?? "",
        chunks: chunks.map(({ fileName, moduleIds, imports, dynamicImports, isEntry }) => ({
          fileName,
          modules: moduleIds,
          imports,
          dynamicImports,
          isEntry,
        })),
        exports: entry.exports,
        staticExports: parsed.module.staticExports.length,
        dependents,
      })
    },
  }
}

async function buildWorkers(entry: string, plugins: Plugin[]): Promise<EmittedWorkerGraph[]> {
  const graphs: EmittedWorkerGraph[] = []
  await build({
    configFile: false,
    logLevel: "silent",
    root: resolve(import.meta.dir, ".."),
    plugins,
    worker: { format: "es", plugins: () => [captureEmittedWorkerGraphs(graphs)] },
    build: {
      write: false,
      target: "esnext",
      lib: { entry, formats: ["es"], fileName: "runtime" },
    },
  })
  expect(graphs.map(({ worker }) => worker)).toEqual(
    expect.arrayContaining(EXPECTED_ALL_WORKERS.slice()),
  )
  return graphs
}

/** True when any chunk in `graph` bundles a module matching `pattern`. */
function graphHasModule(graph: EmittedWorkerGraph, pattern: RegExp): boolean {
  for (const chunk of graph.chunks) {
    if (chunk.modules.some((module) => pattern.test(module))) return true
  }
  return false
}

const isDeviceFile = ({ worker }: EmittedWorkerGraph) => worker in DEVICE_FILES

function onlyGraph(graphs: readonly EmittedWorkerGraph[], worker: string): EmittedWorkerGraph {
  const matching = graphs.filter((graph) => graph.worker === worker)
  expect(matching, `${worker} should be built once`).toHaveLength(1)
  return matching[0]!
}

/** A Worker or device file that needs nothing but itself. */
function expectOneFile(graph: EmittedWorkerGraph): void {
  expect(graph.chunks, `${graph.worker} should be one file`).toHaveLength(1)
  expect(graph.chunks[0]!.imports).toEqual([])
  expect(graph.chunks[0]!.dynamicImports).toEqual([])
}

/** Workers whose entry another chunk imports or could import: WebKit evaluates those twice. */
function reenterable(graphs: readonly EmittedWorkerGraph[]) {
  return graphs
    .filter((graph) => !isDeviceFile(graph))
    .filter(
      (graph) => graph.dependents.length > 0 || graph.exports.length > 0 || graph.staticExports > 0,
    )
    .map((graph) => ({
      worker: graph.worker,
      exports: graph.exports.length,
      staticExports: graph.staticExports,
      dependents: graph.dependents,
    }))
}

for (const [kind, entry] of [
  ["source", "index.ts"],
  ["prepared Node", "dist/index.js"],
] as const) {
  test(
    `a Vite build of the ${kind} runtime entry emits no raw TypeScript`,
    async () => {
      const result = await build({
        configFile: false,
        logLevel: "silent",
        root: resolve(import.meta.dir, ".."),
        build: {
          write: false,
          minify: false,
          lib: { entry, formats: ["es"], fileName: "runtime" },
        },
      })
      const results = Array.isArray(result) ? result : [result]
      const outputs = results.flatMap((output) => ("output" in output ? output.output : []))
      const names = outputs.map((output) => output.fileName)
      expect(names).toContain("runtime.js")
      expect(names.some((name) => /^assets\/fs-worker-.*\.js$/.test(name))).toBe(true)
      expect(names.some((name) => /^assets\/opfs-io-worker-.*\.js$/.test(name))).toBe(true)
      expect(names.filter((name) => /\.m?ts$/.test(name))).toEqual([])
      const inlined = outputs.filter((output) => {
        const code = output.type === "chunk" ? output.code : String(output.source)
        return code.includes(RAW_TYPESCRIPT_DATA_URL)
      })
      expect(inlined.map((output) => output.fileName)).toEqual([])
    },
    BUILD_TIMEOUT_MS,
  )

  test(
    `waffle() ships every ${kind} Worker as one file except the display service's GPU replay`,
    async () => {
      const graphs = await buildWorkers(entry, [waffle({ isolationHeaders: false })])
      const split = graphs.filter(({ chunks }) => chunks.length > 1)
      expect(split.map(({ worker }) => worker)).toEqual([DISPLAY_WORKER])
      expect(graphHasModule(split[0]!, DISPLAY_SERVICE_MODULE)).toBe(true)
      const mediaGraphs = graphs.filter((graph) => graphHasModule(graph, MEDIA_SERVICE_MODULE))
      expect(mediaGraphs).toHaveLength(1)
      expect(mediaGraphs[0]!.chunks).toHaveLength(1)
      const workletGraphs = graphs.filter((graph) => graphHasModule(graph, AUDIO_WORKLET_MODULE))
      expect(workletGraphs).toHaveLength(1)
      expect(workletGraphs[0]!.chunks).toHaveLength(1)

      const chunks = split.flatMap((graph) => graph.chunks)
      const replay = chunks.filter(({ modules }) =>
        modules.some((module) => GPU_REPLAY_MODULE.test(module)),
      )
      expect(replay.map(({ isEntry }) => isEntry)).toEqual([false])
      // A static import would load the replay with the service.
      const { fileName } = replay[0]!
      expect(chunks.filter(({ imports }) => imports.includes(fileName))).toEqual([])
      expect(chunks.some(({ dynamicImports }) => dynamicImports.includes(fileName))).toBe(true)
      expect(reenterable(graphs)).toEqual([])

      const programWorker = onlyGraph(graphs, PROGRAM_WORKER)
      expectOneFile(programWorker)
      // The prepared Node build of the program Worker is one file already.
      const devices = kind === "source" ? Object.entries(DEVICE_FILES) : []
      expect(graphs.filter(isDeviceFile)).toHaveLength(devices.length)
      for (const [name, only] of devices) {
        const file = onlyGraph(graphs, name)
        expectOneFile(file)
        expect(file.staticExports).toBeGreaterThan(0)
        expect(graphHasModule(file, only)).toBe(true)
        expect(graphHasModule(programWorker, only), `the program Worker has ${name}`).toBe(false)
      }
    },
    BUILD_TIMEOUT_MS,
  )

  test(
    `a Vite app on the ${kind} runtime ships only the companion build of Wafflify`,
    async () => {
      const packageRoot = resolve(import.meta.dir, "..")
      const root = await mkdtemp(join(tmpdir(), "waffle-vite-wafflify-"))
      try {
        const app = join(root, "app.js")
        const runtime = JSON.stringify(join(packageRoot, entry))
        await writeFile(app, `import { createRuntime } from ${runtime}\ncreateRuntime()\n`)
        const graphs: EmittedWorkerGraph[] = []
        const result = await build({
          configFile: false,
          logLevel: "silent",
          root,
          plugins: [waffle({ isolationHeaders: false })],
          worker: { format: "es", plugins: () => [captureEmittedWorkerGraphs(graphs)] },
          build: { write: false, target: "esnext", rolldownOptions: { input: app } },
        })
        const results = Array.isArray(result) ? result : [result]
        const outputs = results.flatMap((output) => ("output" in output ? output.output : []))
        const drivers = outputs.filter((output) => /wafflify.*\.wasm$/.test(output.fileName))
        expect(drivers).toHaveLength(1)
        const [driver] = drivers
        if (driver?.type !== "asset") throw new Error("Expected the driver as an asset")
        const companion = join(packageRoot, "interrupt", WAFFLIFY_ASSETS.companion)
        expect(Buffer.from(driver.source).equals(await readFile(companion))).toBe(true)
        const page = outputs.flatMap((output) => (output.type === "chunk" ? output.moduleIds : []))
        expect(page.filter((module) => WAFFLIFY_PREPARE_MODULE.test(module))).toEqual([])
        expect(graphs.filter((graph) => graphHasModule(graph, WAFFLIFY_PREPARE_MODULE))).toEqual([])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    BUILD_TIMEOUT_MS,
  )

  // Other bundlers, and Vite without waffle(), still split every Worker.
  test(
    `code-split ${kind} Vite workers never export symbols or get imported by their own chunks`,
    async () => {
      const graphs = await buildWorkers(entry, [])
      for (const service of [DISPLAY_SERVICE_MODULE, MEDIA_SERVICE_MODULE]) {
        const matches = graphs.filter((graph) => service.test(graph.entryModule))
        expect(matches).toHaveLength(1)
        expect(matches[0]!.chunks.length).toBeGreaterThan(1)
      }
      const splitWorkers =
        kind === "source"
          ? EXPECTED_SHARED_SPLIT_WORKERS.concat(["preview1-worker"])
          : EXPECTED_SHARED_SPLIT_WORKERS
      for (const worker of splitWorkers) {
        const matching = graphs.filter((item) => item.worker === worker)
        expect(matching.length, `${worker} should be emitted`).toBeGreaterThan(0)
        for (const graph of matching) {
          expect(graph.chunks.length, `${worker} should stay code-split`).toBeGreaterThan(1)
        }
      }
      expect(reenterable(graphs)).toEqual([])
    },
    BUILD_TIMEOUT_MS,
  )
}

test(
  "an app can inline the display Worker while the runtime's own keeps its lazy GPU replay",
  async () => {
    const packageRoot = resolve(import.meta.dir, "..")
    const root = await mkdtemp(join(tmpdir(), "waffle-vite-inline-"))
    try {
      const entry = join(root, "app.js")
      const runtime = JSON.stringify(join(packageRoot, "index.ts"))
      const display = JSON.stringify(`${join(packageRoot, PUBLIC_DISPLAY_ENTRY)}?worker&inline`)
      await writeFile(
        entry,
        `export * from ${runtime}\nexport { default as Display } from ${display}\n`,
      )
      const graphs = await buildWorkers(entry, [waffle({ isolationHeaders: false })])
      const chunksOf = (name: string) =>
        graphs.filter(({ worker }) => worker === name).map(({ chunks }) => chunks)

      // A Blob Worker cannot resolve a relative chunk, so everything has to be in its one file.
      const [inlined] = chunksOf(PUBLIC_DISPLAY_WORKER)
      expect(inlined).toHaveLength(1)
      expect(inlined![0]!.modules.some((module) => GPU_REPLAY_MODULE.test(module))).toBe(true)
      expect(inlined![0]!.dynamicImports).toEqual([])
      const displayService = graphs.find((graph) => DISPLAY_SERVICE_MODULE.test(graph.entryModule))
      expect(displayService?.chunks.length).toBeGreaterThan(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  BUILD_TIMEOUT_MS,
)

test(
  "an app can inline the program Worker while the runtime's own loads its device files",
  async () => {
    const packageRoot = resolve(import.meta.dir, "..")
    const root = await mkdtemp(join(tmpdir(), "waffle-vite-inline-program-"))
    try {
      const entry = join(root, "app.js")
      const runtime = JSON.stringify(join(packageRoot, "index.ts"))
      const program = JSON.stringify(`${join(packageRoot, PUBLIC_PROGRAM_ENTRY)}?worker&v=1&inline`)
      await writeFile(
        entry,
        `export * from ${runtime}\nexport { default as Program } from ${program}\n`,
      )
      const graphs = await buildWorkers(entry, [waffle({ isolationHeaders: false })])
      const inlined = onlyGraph(graphs, "inline-preview1-worker")
      expectOneFile(inlined)
      const own = onlyGraph(graphs, PROGRAM_WORKER)
      expectOneFile(own)
      for (const [name, only] of Object.entries(DEVICE_FILES)) {
        expect(graphHasModule(inlined, only), `the inlined Worker lacks ${name}`).toBe(true)
        expect(graphHasModule(own, only), `the program Worker has ${name}`).toBe(false)
      }
      expect(reenterable(graphs)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  BUILD_TIMEOUT_MS,
)

test(
  "an app's own Worker around the program Worker holds the device code",
  async () => {
    const packageRoot = resolve(import.meta.dir, "..")
    const root = await mkdtemp(join(tmpdir(), "waffle-vite-own-program-"))
    try {
      const program = JSON.stringify(join(packageRoot, PUBLIC_PROGRAM_ENTRY))
      await writeFile(join(root, "own-worker.js"), `import ${program}\n`)
      const entry = join(root, "app.js")
      await writeFile(entry, `export { default as Program } from "./own-worker.js?worker&inline"\n`)
      const graphs: EmittedWorkerGraph[] = []
      await build({
        configFile: false,
        logLevel: "silent",
        root,
        plugins: [waffle({ isolationHeaders: false })],
        worker: { plugins: () => [captureEmittedWorkerGraphs(graphs)] },
        build: {
          write: false,
          target: "esnext",
          lib: { entry, formats: ["es"], fileName: "app" },
        },
      })
      expect(graphs.map(({ worker }) => worker)).toEqual(["own-worker"])
      expectOneFile(graphs[0]!)
      for (const only of Object.values(DEVICE_FILES))
        expect(graphHasModule(graphs[0]!, only)).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  BUILD_TIMEOUT_MS,
)

test(
  "a built Vite consumer using runtime.audio(), runtime.media(), and public worker entries emits compiled JS chunks with no raw TypeScript",
  async () => {
    const packageRoot = resolve(import.meta.dir, "..")
    const root = await mkdtemp(join(tmpdir(), "waffle-vite-audio-media-"))
    try {
      const entry = join(root, "app.ts")
      const runtime = JSON.stringify(join(packageRoot, "index.ts"))
      const mediaPublic = JSON.stringify(`${join(packageRoot, PUBLIC_MEDIA_ENTRY)}?worker&inline`)
      const workletPublic = JSON.stringify(
        `${join(packageRoot, PUBLIC_AUDIO_WORKLET_ENTRY)}?worker&url`,
      )
      await writeFile(
        entry,
        [
          `import { createRuntime } from ${runtime};`,
          `import MediaWorker from ${mediaPublic};`,
          `import workletUrl from ${workletPublic};`,
          "async function start() {",
          "  const runtime = createRuntime();",
          "  const [audio, media] = await Promise.all([runtime.audio(), runtime.media()]);",
          "  return { audio, media, MediaWorker, workletUrl };",
          "}",
          "Object.assign(globalThis, { __waffleConsumerStart: start });",
        ].join("\n"),
      )
      const graphs: EmittedWorkerGraph[] = []
      const result = await build({
        configFile: false,
        logLevel: "silent",
        root,
        plugins: [waffle({ isolationHeaders: false })],
        worker: { format: "es", plugins: () => [captureEmittedWorkerGraphs(graphs)] },
        build: {
          write: false,
          minify: false,
          target: "esnext",
          rolldownOptions: { input: entry },
        },
      })
      const results = Array.isArray(result) ? result : [result]
      const outputs = results.flatMap((output) => ("output" in output ? output.output : []))
      const names = outputs.map((output) => output.fileName)
      expect(names.filter((name) => /\.m?ts$/.test(name))).toEqual([])
      const rawTs = outputs.filter((output) => {
        const code = output.type === "chunk" ? output.code : String(output.source)
        return code.includes(RAW_TYPESCRIPT_DATA_URL)
      })
      expect(rawTs.map((output) => output.fileName)).toEqual([])

      // Both the runtime's default audio worklet and public audio-worklet export emit compiled JS registering the mixer.
      const workletAssets = outputs.filter(
        (output) => output.type === "asset" && /worklet-.*\.js$/.test(output.fileName),
      )
      expect(workletAssets.length).toBeGreaterThan(0)
      for (const asset of workletAssets) {
        const text = String(asset.type === "asset" ? asset.source : "")
        expect(text).toContain("waffle-audio-mixer")
      }
      const media = graphs.find((graph) => PUBLIC_MEDIA_MODULE.test(graph.entryModule))
      expect(media?.chunks).toHaveLength(1)
      expect(graphs.some((graph) => MEDIA_SERVICE_MODULE.test(graph.entryModule))).toBe(true)
      expect(graphs.some((graph) => graphHasModule(graph, AUDIO_WORKLET_MODULE))).toBe(true)
      expect(reenterable(graphs)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  BUILD_TIMEOUT_MS,
)

for (const base of ["/app-base/", "./"] as const) {
  test(
    `a built Vite consumer under base ${JSON.stringify(base)} emits base-aware AudioWorklet and media Worker URLs`,
    async () => {
      const packageRoot = resolve(import.meta.dir, "..")
      const root = await mkdtemp(join(tmpdir(), "waffle-vite-base-"))
      try {
        await writeFile(join(root, "index.html"), '<script type="module" src="/main.ts"></script>')
        await writeFile(
          join(root, "main.ts"),
          [
            `import { createRuntime } from ${JSON.stringify(join(packageRoot, "index.ts"))};`,
            "async function start() {",
            "  const runtime = createRuntime();",
            "  return Promise.all([runtime.audio(), runtime.media()]);",
            "}",
            "Object.assign(globalThis, { __waffleBaseStart: start });",
          ].join("\n"),
        )
        const result = await build({
          configFile: false,
          logLevel: "silent",
          root,
          base,
          plugins: [waffle({ isolationHeaders: false })],
          build: { write: false, minify: false, target: "esnext" },
        })
        const results = Array.isArray(result) ? result : [result]
        const outputs = results.flatMap((output) => ("output" in output ? output.output : []))
        expect(outputs.filter((output) => /\.m?ts$/.test(output.fileName))).toEqual([])
        const workletAsset = outputs.find(
          (output) => output.type === "asset" && /^assets\/worklet-.*\.js$/.test(output.fileName),
        )
        expect(workletAsset).toBeDefined()
        const workletFile = workletAsset!.fileName.replace(/^assets\//, "")
        const ownerChunk = outputs.find(
          (output) => output.type === "chunk" && output.code.includes(workletFile),
        )
        expect(ownerChunk).toBeDefined()
        if (ownerChunk?.type !== "chunk") throw new Error("Expected chunk referencing worklet")
        if (base === "/app-base/") {
          expect(ownerChunk.code).toContain(`/app-base/assets/${workletFile}`)
        } else {
          expect(ownerChunk.code).toContain(`new URL("${workletFile}", import.meta.url).href`)
        }
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    BUILD_TIMEOUT_MS,
  )
}
