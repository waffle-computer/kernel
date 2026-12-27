import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin, PreviewServer, ViteDevServer } from "vite"

export interface WaffleViteOptions {
  readonly isolationHeaders?: boolean
  readonly excludeOptimizeDeps?: readonly string[]
}

const RUNTIME_PACKAGE = "@waffle-os/runtime"

const packages = [RUNTIME_PACKAGE, "@waffle-os/relay", "@waffle-os/base", "bash-web", "bun-wasm"]

/** The parsed `package.json` in `directory`, or undefined when it has none. */
function readManifest(directory: string): unknown {
  try {
    return JSON.parse(readFileSync(join(directory, "package.json"), "utf8"))
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}

function familyDependencies(root: string): string[] {
  let directory = resolve(root)
  for (;;) {
    const manifest = readManifest(directory)
    if (manifest !== undefined)
      return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
        .flatMap((field) => dependencyNames(manifest, field))
        .filter((name) => name.startsWith("@waffle-os/"))
    const parent = dirname(directory)
    if (parent === directory) return []
    directory = parent
  }
}

function dependencyNames(manifest: unknown, field: string): string[] {
  if (!manifest || typeof manifest !== "object") return []
  const dependencies: unknown = Reflect.get(manifest, field)
  return dependencies && typeof dependencies === "object" ? Object.keys(dependencies) : []
}

/** Where the runtime keeps the display service it starts, as source or as the prepared Node build. */
const DISPLAY_WORKER_ENTRY =
  /^(.+?)[\\/](?:dist[\\/])?browser[\\/]display[\\/]service-worker\.[jt]s$/

/** Where the runtime keeps the audio owner whose default worklet URL Vite compiles into JS. */
const AUDIO_OWNER_ENTRY = /^(.+?)[\\/](?:dist[\\/])?browser[\\/]audio[\\/]owner\.([jt]s)$/
const DEFAULT_AUDIO_WORKLET_FN =
  /function defaultWorkletUrl\(\)[^{]*\{[\s\S]*?return new URL\([^)]*\)\.href;?\s*\}/

/** The package name in `directory`, or undefined without a manifest this can read. */
function packageName(directory: string): unknown {
  try {
    const manifest = readManifest(directory)
    return manifest && typeof manifest === "object" ? Reflect.get(manifest, "name") : undefined
  } catch {
    // Vite builds an app whose nested manifest this cannot read, so it must not stop the build.
    return undefined
  }
}

/** The folder of the package that this file is in, as source or in `dist`. */
function packageFolder(): string {
  const own = dirname(fileURLToPath(import.meta.url))
  return packageName(own) === RUNTIME_PACKAGE ? own : dirname(own)
}

/** Whether `input` is the runtime's own `entry`, not an app's file at the same path. */
function isRuntimeEntry(input: unknown, entry: RegExp): boolean {
  if (typeof input !== "string") return false
  const root = entry.exec(input)?.[1]
  return root !== undefined && packageName(root) === RUNTIME_PACKAGE
}

/** File extension (`ts` or `js`) when `id` is the runtime's own audio owner module. */
function runtimeAudioOwnerExtension(id: string): string | undefined {
  const clean = id.split("?", 1)[0] ?? id
  const match = AUDIO_OWNER_ENTRY.exec(clean)
  if (!match?.[1] || !match[2]) return undefined
  return packageName(match[1]) === RUNTIME_PACKAGE ? match[2] : undefined
}

/**
 * Emits a Worker as one file. Every command, fork child and thread starts a new Worker, and a split
 * one loads its chunks again in stages. The display service starts once per page and keeps its
 * chunks, so its WebGPU replay loads only when a guest opens the GPU.
 *
 * Vite asks for fresh plugins for each Worker it bundles, so an instance sees one entry. It builds
 * each entry once and drops the query first, so this cannot tell an inlined Worker from a file. An
 * inlined Worker cannot load chunks; `browser/display/worker-entry.ts` is the entry apps inline.
 */
function workerOutput(): Plugin {
  let split = false
  return {
    name: "waffle:worker-output",
    options(options) {
      split = isRuntimeEntry(options.input, DISPLAY_WORKER_ENTRY)
      // An app names a program's adapter with `./adapter.ts?worker&url`. Without this, Vite takes its default export away.
      return { ...options, preserveEntrySignatures: "exports-only" }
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
    // The dev server gives `wafflify.wasm` only from folders in this list. A linked package, or one in a store that several apps
    // share, is outside of the app. In `config` the list would replace Vite's own.
    configResolved({ server }) {
      server.fs.allow.push(packageFolder())
    },
    transform(code, id) {
      const ext = runtimeAudioOwnerExtension(id)
      if (!ext || !DEFAULT_AUDIO_WORKLET_FN.test(code)) return null
      const replaced = code.replace(
        DEFAULT_AUDIO_WORKLET_FN,
        "function defaultWorkletUrl() { return __waffleAudioWorkletUrl; }",
      )
      const specifier = JSON.stringify(`./worklet.${ext}?worker&url`)
      return `import __waffleAudioWorkletUrl from ${specifier};\n${replaced}`
    },
    configureServer: options.isolationHeaders === false ? undefined : addIsolationHeaders,
    configurePreviewServer: options.isolationHeaders === false ? undefined : addIsolationHeaders,
  }
}
