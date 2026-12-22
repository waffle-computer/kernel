import { posix, resolve } from "node:path"
import { prepareSleepLeaf } from "./sleep-worker-fixture.js"

// The program Worker's code as a browser fetches it, one request per script, with a page that puts
// a program to sleep. The runners decide which request fails or waits.

const ROOT = resolve(import.meta.dir, "..")
const STATIC_IMPORT = "import-statement"

export const PROGRAM = "sleep-read.wasm"
export const WORKER = "preview1-worker.js"
/** Where the program Worker's lazily loaded scripts are served. */
export const WORKER_CODE = "program/"
export const WORKER_SOURCE = "browser/worker.ts"
export const SLEEP_SOURCE = "browser/worker/sleep/worker-sleep.ts"
export const RESTORE_SOURCE = "browser/worker/restore.ts"

interface Scripts {
  /** What the server answers, by path. */
  readonly files: ReadonlyMap<string, Blob>
  /** The script a source module became, for modules loaded on their own. */
  readonly paths: ReadonlyMap<string, string>
  /** The scripts a script needs before it runs. */
  readonly needs: ReadonlyMap<string, readonly string[]>
}

/** Builds `entries` and what they load into `directory`. With `atRoot` the entries stay outside it. */
async function bundle(
  entries: readonly string[],
  directory: string,
  atRoot = false,
): Promise<Scripts> {
  const { success, logs, outputs, metafile } = await Bun.build({
    entrypoints: entries.map((entry) => resolve(ROOT, entry)),
    root: ROOT,
    target: "browser",
    splitting: true,
    metafile: true,
    naming: {
      entry: `${atRoot ? "" : directory}[name].js`,
      chunk: `${directory}[name]-[hash].js`,
    },
  })
  if (!success || !metafile) throw new AggregateError(logs, `Failed to build ${entries.join(", ")}`)
  const paths = new Map<string, string>()
  const needs = new Map<string, readonly string[]>()
  for (const [output, { entryPoint, imports }] of Object.entries(metafile.outputs)) {
    const script = posix.normalize(output)
    if (entryPoint) paths.set(entryPoint, script)
    const required = imports.filter(({ kind }) => kind === STATIC_IMPORT)
    needs.set(
      script,
      required.map(({ path }) => posix.normalize(path)),
    )
  }
  const files = new Map(outputs.map((output) => [posix.normalize(output.path), output]))
  return { files, paths, needs }
}

/** `script` and every script it needs, directly or not. */
export function closure(
  needs: Scripts["needs"],
  script: string,
  found = new Set<string>(),
): Set<string> {
  if (found.has(script)) return found
  found.add(script)
  for (const needed of needs.get(script) ?? []) closure(needs, needed, found)
  return found
}

const [program, services, page, leaf] = await Promise.all([
  bundle(["browser/preview1-worker.ts"], WORKER_CODE, true),
  bundle(
    [
      "browser/fs-worker.ts",
      "browser/process-owner-worker.ts",
      "browser/notification-worker.ts",
      "browser/display/service-worker.ts",
    ],
    "services/",
    true,
  ),
  bundle(["tests/worker-loading-browser.ts"], "page/"),
  prepareSleepLeaf(),
])
/** The program that sleeps in a terminal read. */
export const sleeper = leaf
export const workerScripts: Scripts = {
  files: new Map([program, services, page].flatMap((scripts) => Array.from(scripts.files))),
  paths: program.paths,
  needs: program.needs,
}
