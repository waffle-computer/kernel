import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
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

/**
 * Where the runtime keeps the Worker that runs programs. Only the source build splits it: the
 * prepared Node build is one file already.
 */
const PROGRAM_WORKER_ENTRY = /^(.+?)[\\/]browser[\\/]preview1-worker\.ts$/

/** The files a program Worker loads for a program that has or imports a GPU, audio or media. */
const DEVICE_FILE_ENTRY =
  /^(.+?)[\\/]browser[\\/](?:gpu[\\/]gpu|audio[\\/]audio|media[\\/]media)-guest\.ts$/
const DEVICE_FILE_IMPORT = /\bimport\(\s*["'](\.\.\/(gpu|audio|media)\/\2-guest)\.js["']\s*\)/g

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
 * Loads each device from a file of its own. As chunks of the program Worker they would import code
 * from its entry, which WebKit then evaluates twice. The imports go last so that lines keep their
 * numbers.
 */
function loadDeviceFiles(code: string): string | undefined {
  const urls: string[] = []
  const loading = code.replace(DEVICE_FILE_IMPORT, (_import, path: string, device: string) => {
    const url = `__waffle_${device}_file`
    urls.push(`import ${url} from ${JSON.stringify(`${path}.ts?worker&url`)};`)
    return `import(/* @vite-ignore */ ${url})`
  })
  return urls.length > 0 ? [loading].concat(urls).join("\n") : undefined
}

/** Vite reads these two flags wherever they stand in the query. */
function inlinesWorker(source: string): boolean {
  const query = new URLSearchParams(source.split("?", 2)[1])
  return query.has("worker") && query.has("inline")
}

/** An inlined Worker cannot load files beside it, so an app inlines the entry that needs none. */
const inlineProgramWorker: Plugin["resolveId"] = {
  order: "pre",
  async handler(source, importer, options) {
    if (!inlinesWorker(source)) return null
    const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
    if (!resolved) return null
    const [file = "", query = ""] = resolved.id.split("?", 2)
    if (!isRuntimeEntry(file, PROGRAM_WORKER_ENTRY)) return resolved
    return `${join(dirname(file), "worker/inline-preview1-worker.ts")}?${query}`
  },
}

/**
 * Emits a Worker as one file. Every command, fork child and thread starts a new Worker, and a split
 * one loads its chunks again in stages. The display service starts once per page and keeps its
 * chunks, so its WebGPU replay loads only when a guest opens the GPU. The program Worker has a file
 * for each device, which only the programs that use the device load.
 *
 * Vite asks for fresh plugins for each Worker it bundles, so an instance sees one entry. It builds
 * each entry once and drops the query first, so this cannot tell an inlined Worker from a file. An
 * inlined Worker cannot load chunks; `browser/display/worker-entry.ts` is the entry apps inline.
 */
function workerOutput(): Plugin {
  let split = false
  let runsPrograms = false
  return {
    name: "waffle:worker-output",
    options(options) {
      split = isRuntimeEntry(options.input, DISPLAY_WORKER_ENTRY)
      runsPrograms = isRuntimeEntry(options.input, PROGRAM_WORKER_ENTRY)
      if (!isRuntimeEntry(options.input, DEVICE_FILE_ENTRY)) return null
      // Vite drops the exports of what it builds as a Worker, and a program Worker imports this.
      return { ...options, preserveEntrySignatures: "strict" }
    },
    resolveId: inlineProgramWorker,
    transform(code) {
      const loading = runsPrograms ? loadDeviceFiles(code) : undefined
      return loading === undefined ? null : { code: loading, map: null }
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
    resolveId: inlineProgramWorker,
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
