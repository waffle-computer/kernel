/**
 * Bytes of the files that a page loads, minified, and with gzip level 9, each file on its own. Files in one row share
 * what they have in common. Usage: size.ts LAB_DIRECTORY... to compare several versions of `lab`.
 */
import { existsSync } from "node:fs"
import { gzipSync } from "node:zlib"

const ROWS = [
  ["combined/worker.ts"],
  ["combined/disk-worker.ts"],
  ["combined/page.ts"],
  ["threads/lane/worker.ts"],
  ["threads/lane/runner.ts"],
  ["combined/worker.ts", "combined/disk-worker.ts"],
  ["combined/worker.ts", "combined/disk-worker.ts", "threads/lane/worker.ts"],
] as const
async function sizeOf(lab: string, files: readonly string[]): Promise<{ readonly raw: number; readonly gzip: number }> {
  const entrypoints = files.map((file) => `${lab}/${file}`).filter((path) => existsSync(path))
  if (entrypoints.length === 0) return { raw: 0, gzip: 0 }
  const built = await Bun.build({ entrypoints, splitting: files.length > 1, target: "browser", format: "esm", minify: true, define: { "process.env.LAB_FIVE": '""' } })
  if (!built.success) throw new Error(built.logs.join("\n"))
  const all = await Promise.all(built.outputs.map(async (file) => new Uint8Array(await file.arrayBuffer())))
  return { raw: all.reduce((sum, { length }) => sum + length, 0), gzip: all.reduce((sum, bytes) => sum + gzipSync(bytes, { level: 9 }).length, 0) }
}
const [first, ...others] = process.argv.slice(2) as [string, ...string[]]
for (const row of ROWS) {
  const before = await sizeOf(first, row)
  const changes = await Promise.all(others.map((lab) => sizeOf(lab, row)))
  console.log(row.join(" + "), before.raw, before.gzip, changes.map(({ raw, gzip }) => `| ${raw} ${gzip} (${gzip >= before.gzip ? "+" : ""}${gzip - before.gzip})`).join(" "))
}
