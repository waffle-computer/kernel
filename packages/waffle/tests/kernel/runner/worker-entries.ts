/** A lazy chunk that imports the Worker's own URL can run its startup twice in older WebKit (bug 324459). */
import { deepStrictEqual } from "node:assert"
import { posix } from "node:path"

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
    const { imports, exports } = scanner.scan(source)
    if (entries.has(file) && exports.length)
      throw new Error(`Worker entry ${file} exports ${exports.join(", ")}`)
    const from = new URL(file, "https://app.example/")
    for (const { path } of imports) {
      const target = new URL(path, from)
      if (target.origin === from.origin && entries.has(target.pathname.slice(1)))
        throw new Error(`${file} imports Worker entry ${path}`)
    }
  }
}
