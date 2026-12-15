import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { parseSync } from "oxc-parser"
import { build, type Plugin } from "vite"
import { waffle } from "../vite.js"

// Vite copies a file named by a bare `new URL("<path>", import.meta.url)` into the build verbatim,
// or inlines it as a data URL in library mode. Only `new Worker(new URL(...), {...})` becomes a
// JavaScript Worker chunk. A raw TypeScript asset is dead weight, and a broken Worker if loaded.
const RAW_TYPESCRIPT_DATA_URL = "data:video/mp2t"
// Each case bundles the runtime and its Workers. On a busy runner the build can exceed Bun's 5 s default.
const BUILD_TIMEOUT_MS = 30_000

interface EmittedWorkerGraph {
  readonly entry: string
  readonly chunkCount: number
  readonly exports: readonly string[]
  readonly staticExports: number
  readonly dependents: readonly string[]
}

const EXPECTED_SHARED_SPLIT_WORKERS: readonly string[] = [
  "fs-worker",
  "process-owner-worker",
  "service-worker",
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
        entry: entry.fileName,
        chunkCount: chunks.length,
        exports: entry.exports,
        staticExports: parsed.module.staticExports.length,
        dependents,
      })
    },
  }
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
    `code-split ${kind} Vite workers never export symbols or get imported by their own chunks`,
    async () => {
      const graphs: EmittedWorkerGraph[] = []
      await build({
        configFile: false,
        logLevel: "silent",
        root: resolve(import.meta.dir, ".."),
        plugins: [waffle({ singleFileWorkers: false, isolationHeaders: false })],
        worker: { format: "es", plugins: () => [captureEmittedWorkerGraphs(graphs)] },
        build: {
          write: false,
          target: "esnext",
          lib: { entry, formats: ["es"], fileName: "runtime" },
        },
      })
      for (const workerName of EXPECTED_ALL_WORKERS) {
        const pattern = new RegExp(`^assets/${workerName}-.*\\.js$`)
        expect(
          graphs.some((graph) => pattern.test(graph.entry)),
          `missing emitted worker for ${workerName}`,
        ).toBe(true)
      }
      const splitWorkers =
        kind === "source"
          ? EXPECTED_SHARED_SPLIT_WORKERS.concat(["preview1-worker"])
          : EXPECTED_SHARED_SPLIT_WORKERS
      for (const workerName of splitWorkers) {
        const pattern = new RegExp(`^assets/${workerName}-.*\\.js$`)
        const graph = graphs.find((item) => pattern.test(item.entry))
        expect(graph?.chunkCount, `${workerName} should stay code-split`).toBeGreaterThan(1)
      }
      const violations = graphs
        .filter(
          (graph) =>
            graph.dependents.length > 0 || graph.exports.length > 0 || graph.staticExports > 0,
        )
        .map((graph) => ({
          entry: graph.entry,
          exports: graph.exports.length,
          staticExports: graph.staticExports,
          dependents: graph.dependents,
        }))
      expect(violations).toEqual([])
    },
    BUILD_TIMEOUT_MS,
  )
}
