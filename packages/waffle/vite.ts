import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import type { Plugin, PreviewServer, ViteDevServer } from "vite"

export interface WaffleViteOptions {
  readonly isolationHeaders?: boolean
  readonly excludeOptimizeDeps?: readonly string[]
}

const packages = [
  "@waffle-os/runtime",
  "@waffle-os/relay",
  "@waffle-os/base",
  "bash-web",
  "bun-wasm",
]

function familyDependencies(root: string): string[] {
  let directory = resolve(root)
  for (;;) {
    try {
      const manifest: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"))
      return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
        .flatMap((field) => dependencyNames(manifest, field))
        .filter((name) => name.startsWith("@waffle-os/"))
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
      const parent = dirname(directory)
      if (parent === directory) return []
      directory = parent
    }
  }
}

function dependencyNames(manifest: unknown, field: string): string[] {
  if (!manifest || typeof manifest !== "object") return []
  const dependencies: unknown = Reflect.get(manifest, field)
  return dependencies && typeof dependencies === "object" ? Object.keys(dependencies) : []
}

/** The runtime's own display service entry, as source or as the prepared Node build. */
const DISPLAY_WORKER_ENTRY = /[\\/]browser[\\/]display[\\/]service-worker\.[jt]s$/

/**
 * Emits a Worker as one file. Every command, fork child and thread starts a new Worker, and a split
 * one loads its chunks again in stages. The display service starts once per page and keeps its
 * chunks, so its WebGPU replay loads only when a guest opens the GPU.
 *
 * Vite asks for fresh plugins for each Worker it bundles, so an instance sees one entry.
 */
function workerOutput(): Plugin {
  let split = false
  return {
    name: "waffle:worker-output",
    options({ input }) {
      split = typeof input === "string" && DISPLAY_WORKER_ENTRY.test(input)
    },
    outputOptions(options) {
      if (split) return
      // Rolldown renamed the option. Vite 8 bundles Workers with Rolldown, earlier versions with Rollup.
      const singleFile =
        "rolldownVersion" in this.meta ? { codeSplitting: false } : { inlineDynamicImports: true }
      return { ...options, ...singleFile }
    },
  }
}

function addIsolationHeaders({ middlewares }: ViteDevServer | PreviewServer): void {
  middlewares.use((_request, response, next) => {
    response.setHeader("Cross-Origin-Opener-Policy", "same-origin")
    response.setHeader("Cross-Origin-Embedder-Policy", "require-corp")
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin")
    next()
  })
}

export function waffle(options: WaffleViteOptions = {}): Plugin {
  return {
    name: "waffle",
    config(config) {
      const exclude = packages.concat(
        familyDependencies(config.root ?? "."),
        options.excludeOptimizeDeps ?? [],
      )
      return {
        optimizeDeps: { exclude: Array.from(new Set(exclude)) },
        worker: { format: "es", plugins: () => [workerOutput()] },
      }
    },
    configureServer: options.isolationHeaders === false ? undefined : addIsolationHeaders,
    configurePreviewServer: options.isolationHeaders === false ? undefined : addIsolationHeaders,
  }
}
