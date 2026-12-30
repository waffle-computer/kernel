/** A lazy chunk that imports the Worker's own URL can run its startup twice in older WebKit (bug 324459). */
import { deepStrictEqual } from "node:assert"
import { posix } from "node:path"
import { parseSync } from "oxc-parser"

// Program, lane and admission have the same basename, as do display and media.
// An app's adapter also goes through Vite's Worker build and must keep its exports.
const EXPECTED = [
  "disk-worker",
  "runner",
  "service-worker",
  "service-worker",
  "worker",
  "worker",
  "worker",
]
/** Without this line WebKit can end the whole page with a Worker. A bundler drops one that only reads the name. */
export const READS_TYPE_ERROR = /\bglobalThis\.TypeError\s*=\s*TypeError\b/
/** The display's, the one for programs and the one for lanes. */
const PROTECTED = ["service-worker", "worker", "worker"]
const ENTRY = /^(disk-worker|runner|service-worker|worker)-[\w-]{8}\.js$/

export function checkWorkerEntries(scripts: ReadonlyMap<string, string>): void {
  const entries = new Map<string, string>()
  for (const file of scripts.keys()) {
    const name = ENTRY.exec(posix.basename(file))?.[1]
    if (name) entries.set(file, name)
  }
  deepStrictEqual(Array.from(entries.values()).toSorted(), EXPECTED)
  const scanner = new Bun.Transpiler({ loader: "js" })
  for (const [file, source] of scripts) {
    if (entries.has(file)) checkExports(file, source)
    const from = new URL(file, "https://app.example/")
    for (const { path } of scanner.scanImports(source)) {
      const target = new URL(path, from)
      if (target.origin === from.origin && entries.has(target.pathname.slice(1)))
        throw new Error(`${file} imports Worker entry ${path}`)
    }
  }
  const isProtected = ([file]: readonly [string, string]): boolean =>
    READS_TYPE_ERROR.test(scripts.get(file)!)
  const found = Array.from(entries).filter(isProtected)
  deepStrictEqual(found.map(([, name]) => name).toSorted(), PROTECTED)
}

/** Bun's scan lists exported names, so it misses an export that forwards every name. */
function checkExports(file: string, source: string): void {
  const { module, errors } = parseSync(file, source)
  if (errors.length) throw new Error(`${file}: ${errors[0]!.message}`)
  for (const { entries } of module.staticExports) {
    const names = entries.map(({ exportName }) => exportName.name ?? "*")
    if (names.length) throw new Error(`Worker entry ${file} exports ${names.join(", ")}`)
  }
}
