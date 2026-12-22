/** bun volume-table.ts DIR LABEL...: the volume runs of each label, one row per number and one column per engine. */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const [dir, ...labels] = Bun.argv.slice(2)
const ENGINES = ["chromium", "firefox", "webkit"]
type Json = { [key: string]: Json } & number
const get = (from: Json | undefined, path: string): number | undefined => path.split("/").reduce<Json | undefined>((at, key) => at?.[key], from)
const show = (value: number | undefined): string => {
  if (value === undefined || value === null) return "-"
  return value >= 100 ? value.toFixed(0) : value.toFixed(value >= 10 ? 1 : 2)
}
const ROWS: readonly (readonly [string, string, string])[] = [
  ["small change, median", "round 2", "pulse/changeMs/p50"],
  ["small change, p95", "round 2", "pulse/changeMs/p95"],
  ["small change, longest", "round 2", "pulse/changeMs/max"],
  ["small changes over 1 ms", "round 2", "pulse/overOneMs"],
  ["small changes made", "round 2", "pulse/changeMs/n"],
  ["one file written, median", "round 2", "filled/writeOneFileMs/p50"],
  ["one file written, longest", "round 2", "filled/writeOneFileMs/max"],
  ["whole round", "round 2", "filled/fillMs"],
  ["new logs, both rounds", "round 2", "disk/newLogs"],
  ["  work for one", "round 2", "one new log"],
  ["disk Worker held the lock, longest", "round 2", "disk/lockHeldMostMs"],
  ["fsync after a small change, median", "syncs", "syncMs/p50"],
  ["fsync after a small change, p95", "syncs", "syncMs/p95"],
  ["  the change, with a page from disk", "syncs", "changeOneFileMs/p50"],
  ["mount", "mounted again", "ready"],
  ["read back", "mounted again", "checked/readingMs"],
  ["log at mount, MiB", "mounted again", "logBytes"],
  ["file, MiB", "mounted again", "fileBytes"],
  ["disk Worker's own tables, MiB", "mounted again", "privateBytes"],
]
for (const label of labels) {
  const runs = ENGINES.map((engine) => {
    const file = readdirSync(dir!).find((name) => name === `volume-${label}-${engine}.json`)
    return file ? (JSON.parse(readFileSync(join(dir!, file), "utf8")) as Json) : undefined
  })
  console.log(`\n${label}  load ${runs.map((run) => show(get(run, "load1/before"))).join(" / ")}`)
  for (const run of runs) if (run && ("failed" in run || JSON.stringify(run).includes('"ok":false'))) console.log(`  FAILED ${JSON.stringify(run.failed ?? run.result).slice(0, 400)}`)
  for (const [name, part, path] of ROWS) {
    const values = runs.map((run) => {
      const result = run?.result
      const key = Object.keys(result ?? {}).find((k) => k.endsWith(part))
      if (!key) return undefined
      if (path === "one new log") return get(result![key], "disk/newLogMs")! / Math.max(1, get(result![key], "disk/newLogs")!)
      const value = get(result![key], path)
      return path.endsWith("Bytes") && value !== undefined ? value / 2 ** 20 : value
    })
    console.log(`  ${name.padEnd(38)}${values.map((value) => show(value).padStart(10)).join("")}`)
  }
}
export {}
